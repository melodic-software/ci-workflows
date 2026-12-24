"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", name), "utf8"));
const review = readWorkflow("on-pull-request-review.yml");
const queue = readWorkflow("pr-automerge-dependabot-queue.yml");
const contexts = (eventName, { enabled, proceed } = {}) => ({
  github: { event_name: eventName, event: { workflow_run: { head_sha: HEAD } } },
  vars: {
    AUTOMATION_LANES_ENABLED: "true",
    AUTOMATION_LANES_REPO_ENABLED: "true",
    DEPENDABOT_REVIEW_ENABLED: enabled,
  },
  needs: { "verify-trigger": { outputs: { proceed } } },
});

test("the checks that a push of Dependabot requests start the review", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["requested"],
    branches: ["dependabot/**"],
  });
  const resolve = review.jobs["resolve-review-trigger"];
  assert.deepEqual(resolve.permissions, { actions: "read", "pull-requests": "read" });
  for (const [eventName, state, starts] of [
    ["workflow_run", { enabled: "true" }, true],
    ["workflow_run", { enabled: "false" }, false],
    ["workflow_run", {}, false],
    ["pull_request", {}, true],
    ["workflow_dispatch", { enabled: "true" }, false],
    ["workflow_dispatch", { proceed: "true" }, true],
  ]) {
    assert.equal(evaluate(resolve.if, contexts(eventName, state)), starts, eventName);
  }
});

test("the run title names the head commit, which the once-per-commit rule reads", () => {
  const title = review["run-name"];
  assert.equal(evaluate(title, contexts("workflow_run")), `Dependabot review ${HEAD}`);
  assert.equal(evaluate(title, contexts("pull_request")), "");
});

test("the queue job runs after the checks, whoever reopened the update, and after its review", () => {
  const starts = (workflowRun) =>
    evaluate(queue.jobs["check-preflight"].if, {
      github: {
        event_name: "workflow_run",
        ref: "refs/heads/main",
        repository: "o/r",
        event: {
          workflow_run: {
            conclusion: "success",
            head_repository: { full_name: "o/r" },
            ...workflowRun,
          },
        },
      },
    });
  assert.equal(starts({ event: "pull_request", head_branch: "dependabot/npm/a" }), true);
  assert.equal(starts({ event: "workflow_run", head_branch: "main" }), true);
  assert.equal(starts({ event: "pull_request", head_branch: "feature" }), false);
  const update = { event: "pull_request", head_branch: "dependabot/npm/a" };
  assert.equal(starts({ ...update, actor: { login: "someone" } }), true);
  assert.equal(starts({ ...update, conclusion: "failure" }), false);
  assert.equal(starts({ ...update, head_repository: { full_name: "fork/r" } }), false);
});
