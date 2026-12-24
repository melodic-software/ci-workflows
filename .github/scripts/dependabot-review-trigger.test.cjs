"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPOSITORY = "melodic-software/ci-workflows";
const HEAD = "a".repeat(40);
const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "..", "workflows", name), "utf8"));
const review = readWorkflow("on-pull-request-review.yml");
const queue = readWorkflow("pr-automerge-dependabot-queue.yml");
const contexts = (workflowRun) => ({
  github: {
    event_name: "workflow_run",
    ref: "refs/heads/main",
    repository: REPOSITORY,
    event: {
      workflow_run: {
        conclusion: "success",
        event: "pull_request",
        head_branch: "dependabot/npm_and_yarn/a-2",
        head_repository: { full_name: REPOSITORY },
        head_sha: HEAD,
        ...workflowRun,
      },
    },
  },
  vars: {
    AUTOMATION_LANES_ENABLED: "true",
    AUTOMATION_LANES_REPO_ENABLED: "true",
  },
  needs: { "verify-trigger": { outputs: {} } },
});
const allows = (workflow, job, workflowRun) =>
  evaluate(workflow.jobs[job].if, contexts(workflowRun));

test("the checks that Dependabot's push requests start the review, once per push", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["requested"],
    branches: ["dependabot/**"],
  });
  assert.deepEqual(review.jobs["resolve-review-trigger"].permissions, {
    actions: "read",
    "pull-requests": "read",
  });
  const starts = (workflowRun) => allows(review, "resolve-review-trigger", workflowRun);
  assert.equal(starts({}), true);
  assert.equal(starts({ event: "workflow_dispatch" }), false);
  assert.equal(starts({ head_repository: { full_name: "fork/x" } }), false);
});

test("the run title names the head commit, which the once-per-commit rule reads", () => {
  assert.equal(evaluate(review["run-name"], contexts({})), `Dependabot review ${HEAD}`);
  const pullRequest = contexts({});
  pullRequest.github.event_name = "pull_request";
  assert.equal(evaluate(review["run-name"], pullRequest), "");
});

test("the merge queue job runs after a review that started from workflow_run", () => {
  const runs = (workflowRun) => allows(queue, "check-preflight", workflowRun);
  const reviewed = { event: "workflow_run", head_branch: "main" };
  assert.equal(runs({}), true);
  assert.equal(runs(reviewed), true);
  assert.equal(runs({ ...reviewed, conclusion: "failure" }), false);
  assert.equal(runs({ head_branch: "main" }), false);
});
