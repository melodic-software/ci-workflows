"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  PROMOTION_JOB,
  SANDBOX_JOB,
  TRIGGER_JOB,
} = require("../actions/promote-stable-tag/policy.cjs");
const { SANDBOX_REPOSITORY } = require("../actions/promote-stable-tag/render.cjs");
const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const {
  ACTION_DIR,
  RUN_ID,
  createFakeGitHub,
  makeListFile,
  moduleUrl,
  parseOutputs,
} = require("./check-trusted-trigger-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");
const REPORT_JOB = "report-canary";

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(WORKFLOWS_DIR, name), "utf8"));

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

const QUEUE_PUSH_INPUT = "allow-merge-queue-push";

function readQueuePushSwitch({ workflow, gate, callerInputs }) {
  const action = parseWorkflow(fs.readFileSync(path.join(ACTION_DIR, "action.yml"), "utf8"));
  const check = action.runs.steps.find(({ id }) => id === "check");
  const pass = (template, value) =>
    evaluateTemplate(template, { inputs: { [QUEUE_PUSH_INPUT]: value } });
  const declared = workflow.on.workflow_call.inputs[QUEUE_PUSH_INPUT];
  const given = callerInputs?.[QUEUE_PUSH_INPUT] ?? declared.default;
  return pass(check.env.ALLOW_MERGE_QUEUE_PUSH, pass(gate.with[QUEUE_PUSH_INPUT], given));
}

async function verifyPush({
  ref = "refs/heads/main",
  attempt = 1,
  actor,
  callerInputs = jobs[TRIGGER_JOB].with,
  options = {},
}) {
  const { main } = await import(moduleUrl("check-trusted-trigger.mjs"));
  const workflow = readWorkflow("verify-trigger.yml");
  const gate = workflow.jobs[TRIGGER_JOB].steps.find(({ id }) => id === "gate");
  const dir = makeTemporaryDirectory("release-tag-stable-");
  const at = (name) => path.join(dir, name);
  const repository = { full_name: "acme/repo", default_branch: "main" };
  fs.writeFileSync(at("event.json"), JSON.stringify({ ref, repository, sender: actor }));
  await main({
    env: {
      ...gate.env,
      ALLOW_MERGE_QUEUE_PUSH: readQueuePushSwitch({ workflow, gate, callerInputs }),
      OPTIONS_JSON: JSON.stringify(options),
      EVENT_NAME: "push",
      EVENT_PATH: at("event.json"),
      TRIGGER_REF: ref,
      REPOSITORY: repository.full_name,
      TRUSTED_ACTORS_PATH: makeListFile(dir, [{ id: 101, kind: "human", login: "owner-user" }]),
      GITHUB_RUN_ID: RUN_ID,
      GITHUB_RUN_ATTEMPT: String(attempt),
      GITHUB_OUTPUT: at("gate"),
    },
    github: createFakeGitHub({
      [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
        id: Number(RUN_ID),
        run_attempt: attempt,
        actor,
        triggering_actor: actor,
      },
    }),
  });
  const { proceed, reason } = parseOutputs(fs.readFileSync(at("gate"), "utf8"));
  execFileSync("bash", [path.join(ACTION_DIR, "..", "check-kill-switch", "evaluate.sh")], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: at("switches"),
      GATE_PROCEED: proceed,
      GATE_REASON: reason,
      ORG_ON: "true",
      REPO_ON: "true",
    },
  });
  const lines = fs.readFileSync(at("switches"), "utf8").trim().split("\n");
  const outputs = Object.fromEntries(lines.map((line) => line.split("=")));
  const needs = { [TRIGGER_JOB]: { result: "success", outputs } };
  return {
    "trigger-trusted": outputs["trigger-trusted"],
    proceed: outputs.proceed,
    reason: outputs.reason,
    promotes: evaluate(jobs[PROMOTION_JOB].if, { needs }),
  };
}

const queueBot = { id: 118344674, login: "github-merge-queue[bot]", type: "Bot" };
const cleared = { "trigger-trusted": "true", proceed: "true", reason: "ok", promotes: true };
const refused = {
  "trigger-trusted": "false",
  proceed: "false",
  reason: "untrusted-rerunner",
  promotes: false,
};

test("a merge queue push to main starts the promotion, and no other bot push does", async () => {
  const otherBot = { id: 999901, login: "random-bot[bot]", type: "Bot" };
  assert.deepEqual(await verifyPush({ actor: queueBot }), cleared);
  assert.deepEqual(await verifyPush({ actor: queueBot, attempt: 2 }), refused);
  assert.deepEqual(await verifyPush({ actor: queueBot, ref: "refs/heads/feature" }), refused);
  assert.deepEqual(await verifyPush({ actor: otherBot }), refused);
});

test("a caller of verify-trigger that does not set the queue push input refuses the queue", async () => {
  const person = { id: 101, login: "owner-user", type: "User" };
  const callerInputs = {};
  assert.deepEqual(await verifyPush({ actor: queueBot, callerInputs }), refused);
  assert.deepEqual(await verifyPush({ actor: person, callerInputs }), cleared);
  assert.deepEqual(
    await verifyPush({ actor: queueBot, callerInputs, options: { [QUEUE_PUSH_INPUT]: true } }),
    { ...refused, reason: "list-unreadable" },
    "only the dedicated input opts in",
  );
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
  const checkoutJobs = checksJobs.filter(({ steps = [] }) =>
    flattenSteps(steps).some(({ uses = "" }) => uses.startsWith("actions/checkout@")),
  );
  assert.equal(checkoutJobs.length, CHECKS_WORKFLOWS.length);
  for (const { name, steps } of checkoutJobs) {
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
