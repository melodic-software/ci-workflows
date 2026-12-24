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
const contexts = (eventName, proceed) => ({
  github: { event_name: eventName, event: { workflow_run: { head_sha: HEAD } } },
  vars: { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" },
  needs: { "verify-trigger": { outputs: { proceed } } },
});

test("the checks that a push of Dependabot requests start the review", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["requested"],
    branches: ["dependabot/**"],
  });
  const resolve = review.jobs["resolve-dependabot-review"];
  assert.deepEqual(resolve.permissions, { actions: "read", "pull-requests": "read" });
  assert.equal(
    resolve.steps[0].with["dependabot-review-enabled"],
    `\${{ vars.DEPENDABOT_REVIEW_ENABLED }}`,
  );
  const run = ({ actor = "dependabot[bot]", from = "o/r", enabled = "true", lanes = "true" }) => ({
    github: {
      event_name: "workflow_run",
      repository: "o/r",
      event: { workflow_run: { actor: { login: actor }, head_repository: { full_name: from } } },
    },
    vars: {
      AUTOMATION_LANES_ENABLED: lanes,
      AUTOMATION_LANES_REPO_ENABLED: lanes,
      DEPENDABOT_REVIEW_ENABLED: enabled,
    },
  });
  for (const [change, job, step] of [
    [{}, true, true],
    [{ actor: "octocat" }, false, true],
    [{ enabled: "" }, false, true],
    [{ from: "fork/r" }, true, false],
    [{ lanes: "false" }, false, false],
  ]) {
    assert.equal(evaluate(resolve.if, run(change)), job, JSON.stringify(change));
    assert.equal(evaluate(resolve.steps[0].if, run(change)), step, JSON.stringify(change));
  }
});

test("a workflow_run never takes the path of a pull request or a manual review", () => {
  const { if: condition, permissions } = review.jobs["resolve-review-trigger"];
  assert.deepEqual(permissions, { "pull-requests": "read" });
  for (const [eventName, proceed, starts] of [
    ["workflow_run", undefined, false],
    ["pull_request", undefined, true],
    ["workflow_dispatch", undefined, false],
    ["workflow_dispatch", "true", true],
  ]) {
    assert.equal(evaluate(condition, contexts(eventName, proceed)), starts, eventName);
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
  assert.deepEqual(queue.on.workflow_run.branches, ["main", "dependabot/**"]);
  assert.equal(starts({ actor: { login: "someone" } }), true);
  assert.equal(starts({ conclusion: "failure" }), false);
  assert.equal(starts({ head_repository: { full_name: "fork/r" } }), false);
});
