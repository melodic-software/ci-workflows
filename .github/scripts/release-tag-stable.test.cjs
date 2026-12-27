"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { PROMOTION_JOB } = require("../actions/promote-stable-tag/policy.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");
const REPORT_JOB = "report-canary";

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(WORKFLOWS_DIR, name), "utf8"));
const flattenSteps = (steps) => steps.flatMap((step) => step.parallel ?? [step]);

const { on, jobs, permissions, concurrency } = readWorkflow("release-tag-stable.yml");
const canaryJobs = Object.keys(jobs).filter((id) => ![PROMOTION_JOB, REPORT_JOB].includes(id));

test("every push to main runs the canary, one run at a time and none cut short", () => {
  assert.deepEqual(on.push, { branches: ["main"] });
  assert.equal(concurrency["cancel-in-progress"], false);
});

test("the canary calls the shared workflows of the pushed commit, on the sandbox", () => {
  for (const id of canaryJobs) assert.match(jobs[id].uses, /^\$\/\.github\/workflows\//u);
  const { strategy, with: inputs } = jobs["check-sandbox"];
  assert.equal(inputs.repository, "melodic-software/pr-pipeline-sandbox");
  assert.deepEqual(strategy.matrix["execution-mode"], ["single", "split"]);
});

test("the promotion waits for every canary job, and the report for the promotion too", () => {
  assert.deepEqual(jobs[PROMOTION_JOB].needs, canaryJobs);
  assert.equal(jobs[PROMOTION_JOB].if, undefined, "the default success() keeps the tag frozen");
  assert.deepEqual(jobs[REPORT_JOB].needs, [...canaryJobs, PROMOTION_JOB]);
  assert.match(jobs[REPORT_JOB].if, /!cancelled\(\)/u);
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
});

test("run-checks reads the files of its repository input in every job", () => {
  const target = `\${{ inputs.repository || github.repository }}`;
  const called = ["_run-checks-single.yml", "_run-repo-code-checks.yml"];
  for (const file of ["run-checks.yml", ...called]) {
    for (const job of Object.values(readWorkflow(file).jobs)) {
      if (job.uses) {
        assert.equal(job.with.repository, `\${{ inputs.repository }}`, job.uses);
        continue;
      }
      const readers = flattenSteps(job.steps).filter(
        ({ uses = "", with: inputs = {} }) =>
          uses.startsWith("actions/checkout@") || "repository" in inputs,
      );
      assert.ok(readers.length > 0, file);
      for (const step of readers) assert.equal(step.with.repository, target, step.name);
    }
  }
});
