"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  PROMOTION_JOB,
  SANDBOX_JOB,
  TRIGGER_JOB,
} = require("../actions/promote-stable-tag/policy.cjs");
const { SANDBOX_REPOSITORY } = require("../actions/promote-stable-tag/render.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");
const REPORT_JOB = "report-canary";

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(WORKFLOWS_DIR, name), "utf8"));
const flattenSteps = (steps) => steps.flatMap((step) => step.parallel ?? [step]);

const { on, jobs, permissions, concurrency } = readWorkflow("release-tag-stable.yml");
const canaryJobs = Object.keys(jobs).filter((id) => ![PROMOTION_JOB, REPORT_JOB].includes(id));

test("every push to main runs the canary, one at a time, none cut short and none dropped", () => {
  assert.deepEqual(on.push, { branches: ["main"] });
  assert.equal(concurrency["cancel-in-progress"], false);
  assert.equal(concurrency.queue, "max", "the default queue keeps only the newest waiting run");
});

test("the canary calls the shared workflows of the pushed commit, on the sandbox", () => {
  for (const id of ["check-sandbox", TRIGGER_JOB])
    assert.match(jobs[id].uses, /^\$\/\.github\/workflows\//u);
  const { strategy, with: inputs } = jobs["check-sandbox"];
  assert.equal(inputs.repository, SANDBOX_REPOSITORY);
  assert.deepEqual(strategy.matrix["execution-mode"], ["single", "split"]);
});

test("the promotion waits for every canary job, and the report for the promotion too", () => {
  assert.deepEqual(jobs[PROMOTION_JOB].needs, canaryJobs);
  assert.match(jobs[PROMOTION_JOB].if, /\bsuccess\(\)/u);
  assert.deepEqual(jobs[REPORT_JOB].needs, [...canaryJobs, PROMOTION_JOB]);
});

test("the promotion starts only for a run that the trigger job cleared", () => {
  const starts = (outputs) =>
    evaluate(jobs[PROMOTION_JOB].if, { needs: { [TRIGGER_JOB]: { result: "success", outputs } } });
  const cleared = { "trigger-trusted": "true", proceed: "true" };
  assert.equal(starts(cleared), true);
  for (const outputs of [
    { ...cleared, "trigger-trusted": "false" },
    { ...cleared, proceed: "false" },
    { "trigger-trusted": "true" },
    { proceed: "true" },
    { "trigger-trusted": "", proceed: "" },
    {},
    undefined,
  ])
    assert.equal(starts(outputs), false, JSON.stringify(outputs));
  const workflow = readWorkflow("verify-trigger.yml");
  for (const name of Object.keys(cleared)) assert.ok(workflow.on.workflow_call.outputs[name], name);
});

test("the report runs on the default branch whatever the jobs before it did", () => {
  const { if: condition } = jobs[REPORT_JOB];
  assert.match(condition, /!cancelled\(\)/u);
  assert.doesNotMatch(condition, /needs\./u, "a skipped canary job must not hide a failure");
  const runs = (ref) =>
    evaluate(condition, {
      github: { ref, event: { repository: { default_branch: "main" } } },
      needs: {},
    });
  assert.equal(runs("refs/heads/main"), true);
  assert.equal(runs("refs/heads/topic"), false);
});

test("every canary job reads the one sandbox commit that the run resolved", () => {
  const { steps, outputs } = jobs[SANDBOX_JOB];
  const [tip] = steps;
  assert.equal(tip.uses, "$/.github/actions/resolve-branch-tip");
  assert.equal(tip.with.repository, SANDBOX_REPOSITORY);
  assert.equal(outputs.sha, `\${{ steps.${tip.id}.outputs.sha }}`);
  const { needs, with: inputs } = jobs["check-sandbox"];
  assert.equal(needs, SANDBOX_JOB);
  assert.equal(inputs.ref, `\${{ needs.${SANDBOX_JOB}.outputs.sha }}`);
});

test("only the report writes with the job token, and only the promotion holds the App key", () => {
  assert.deepEqual(permissions, {});
  const writers = Object.entries(jobs).flatMap(([id, job]) =>
    Object.entries(job.permissions)
      .filter(([, level]) => level === "write")
      .map(([scope]) => `${id}: ${scope}`),
  );
  assert.deepEqual(writers, [`${REPORT_JOB}: issues`]);
  for (const [id, job] of Object.entries(jobs)) {
    assert.equal(JSON.stringify(job).includes("secrets."), id === PROMOTION_JOB, id);
    assert.equal(job.environment, id === PROMOTION_JOB ? "plugin-release" : undefined, id);
  }
  const mint = jobs[PROMOTION_JOB].steps.find((step) => step.id === "app-token");
  const granted = Object.entries(mint.with).filter(([name]) => name.startsWith("permission-"));
  assert.deepEqual(granted, [["permission-contents", "write"]]);
  assert.deepEqual(jobs[PROMOTION_JOB].permissions, {}, "the promotion uses the App token only");
});

const CHECKS_WORKFLOWS = ["run-checks.yml", "_run-checks-single.yml", "_run-repo-code-checks.yml"];
const checksJobs = CHECKS_WORKFLOWS.flatMap((file) => Object.values(readWorkflow(file).jobs));
const TARGET_INPUTS = { repository: `\${{ inputs.repository }}`, ref: `\${{ inputs.ref }}` };
const TARGET_REPOSITORY = `\${{ inputs.repository || github.repository }}`;

test("run-checks passes its target to every workflow that it calls", () => {
  const calls = checksJobs.filter(({ uses }) => uses);
  assert.equal(calls.length, 2);
  for (const { uses, with: inputs } of calls)
    assert.deepEqual({ repository: inputs.repository, ref: inputs.ref }, TARGET_INPUTS, uses);
});

test("every checks job refuses a wrong target before its only checkout", () => {
  const jobsWithSteps = checksJobs.filter(({ steps }) => steps);
  assert.equal(jobsWithSteps.length, CHECKS_WORKFLOWS.length);
  for (const { name, steps } of jobsWithSteps) {
    const [guard, checkout, ...rest] = flattenSteps(steps);
    assert.equal(guard.uses, "$/.github/actions/check-checkout-target", name);
    assert.deepEqual(guard.with, TARGET_INPUTS);
    assert.equal(guard.if, undefined);
    assert.equal(guard["continue-on-error"], undefined);
    assert.match(checkout.uses, /^actions\/checkout@/u);
    assert.equal(checkout.if, undefined, "a refused target skips the checkout");
    assert.equal(checkout.with.repository, TARGET_REPOSITORY);
    assert.equal(checkout.with.ref, TARGET_INPUTS.ref);
    assert.deepEqual(
      rest.filter(({ uses = "" }) => uses.startsWith("actions/checkout@")),
      [],
    );
    const readers = rest.filter((step) => "repository" in (step.with ?? {}));
    for (const step of readers) assert.equal(step.with.repository, TARGET_REPOSITORY, step.name);
  }
});
