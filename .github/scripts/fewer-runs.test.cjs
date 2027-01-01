"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const read = (file) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "..", "workflows", file), "utf8"));

test("an edit starts the review trigger job only when the base changed", () => {
  const job = read("pr-review-resolve-trigger.yml").jobs["resolve-review-trigger"];
  const starts = (event) =>
    Boolean(
      evaluate(job.if, {
        github: { event_name: "pull_request", event },
        vars: { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" },
      }),
    );
  assert.equal(starts({ action: "edited", changes: { title: { from: "a" } } }), false);
  assert.equal(starts({ action: "edited", changes: { body: { from: "a" } } }), false);
  assert.equal(starts({ action: "edited", changes: { base: { ref: { from: "a" } } } }), true);
  for (const action of ["opened", "synchronize", "reopened", "ready_for_review", "unlabeled"]) {
    assert.equal(starts({ action }), true, action);
  }
});

for (const [file, jobId] of [
  ["maintenance-scan-codeql-caller.yml", "maintenance-scan-codeql"],
  ["release-publish-image.yml", "validate-dockerfiles"],
]) {
  test(`${file} skips a draft and runs when it becomes ready`, () => {
    const workflow = read(file);
    assert.deepEqual(workflow.on.pull_request.types, [
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
    const starts = (eventName, event) =>
      Boolean(
        evaluate(workflow.jobs[jobId].if, { github: { event_name: eventName, event }, vars: {} }),
      );
    assert.equal(starts("pull_request", { pull_request: { draft: true } }), false);
    assert.equal(starts("pull_request", { pull_request: { draft: false } }), true);
    assert.equal(starts("schedule", {}), true);
    assert.equal(starts("workflow_dispatch", {}), true);
  });
}

test("a skipped Dockerfile validation also skips the image build and publication", () => {
  const { jobs } = read("release-publish-image.yml");
  assert.deepEqual(jobs["build-and-scan"].needs, ["validate-dockerfiles"]);
  assert.equal(jobs["build-and-scan"].if, undefined);
  assert.deepEqual(jobs["publish-and-attest"].needs, ["build-and-scan"]);
  assert.doesNotMatch(jobs["publish-and-attest"].if, /always\(|cancelled\(|failure\(/u);
});

test("jobs that need only the commit history download no old file contents", () => {
  const filters = (file) =>
    Object.fromEntries(
      Object.entries(read(file).jobs).flatMap(([id, job]) =>
        flattenSteps(job.steps)
          .filter((step) => step.with?.["fetch-depth"] === 0)
          .map((step) => [id, step.with.filter ?? ""]),
      ),
    );
  assert.deepEqual(filters("_ci.yml"), { "check-managed-files": "blob:none" });
  assert.deepEqual(filters("_pr-test-contracts.yml"), {
    "test-contracts": "blob:none",
    "test-shell-and-evals": "blob:none",
    "test-actions": "blob:none",
    "test-scripts": "blob:none",
    "check-callers": "",
  });
});
