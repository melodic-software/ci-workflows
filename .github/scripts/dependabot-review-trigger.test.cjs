"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const review = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "../workflows/on-pull-request-review.yml"), "utf8"),
);
const contexts = (eventName) => ({
  github: { event_name: eventName, event: { workflow_run: { head_sha: HEAD } } },
  vars: { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" },
  needs: { "verify-trigger": { outputs: {} } },
});

test("the checks that a push of Dependabot requests start the review", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["requested"],
    branches: ["dependabot/**"],
  });
  const resolve = review.jobs["resolve-review-trigger"];
  assert.deepEqual(resolve.permissions, { actions: "read", "pull-requests": "read" });
  for (const [eventName, starts] of [
    ["workflow_run", true],
    ["pull_request", true],
    ["workflow_dispatch", false],
  ]) {
    assert.equal(evaluate(resolve.if, contexts(eventName)), starts, eventName);
  }
});

test("the run title names the head commit, which the once-per-commit rule reads", () => {
  const title = review["run-name"];
  assert.equal(evaluate(title, contexts("workflow_run")), `Dependabot review ${HEAD}`);
  assert.equal(evaluate(title, contexts("pull_request")), "");
});
