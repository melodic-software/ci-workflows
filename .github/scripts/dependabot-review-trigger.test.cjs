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
const contexts = (eventName) => ({
  github: { event_name: eventName, event: { workflow_run: { head_sha: HEAD } } },
});

test("the checks that a push of Dependabot requests start the review", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["requested"],
    branches: ["dependabot/**"],
  });
});

test("every trigger goes through the shared resolver, and only while both lane switches are on", () => {
  const { if: condition, permissions, uses, with: inputs } = review.jobs["resolve-review-trigger"];
  assert.equal(uses, "$/.github/workflows/pr-review-resolve-trigger.yml");
  assert.deepEqual(permissions, { actions: "read", "pull-requests": "read" });
  assert.deepEqual(inputs, {
    "verify-proceed": `\${{ needs.verify-trigger.outputs.proceed }}`,
    "pr-number": `\${{ inputs['pr-number'] }}`,
    "head-sha": `\${{ inputs['head-sha'] }}`,
  });
  assert.match(
    condition,
    /!cancelled\(\)/u,
    "on-pull-request-review.yml: put !cancelled() back in the if of resolve-review-trigger. " +
      "Without it GitHub skips the job whenever verify-trigger is skipped, so no automatic " +
      "review starts. Removing this assertion is not a fix.",
  );
  for (const [organization, repository, starts] of [
    ["true", "true", true],
    ["true", "false", false],
    ["false", "true", false],
  ]) {
    const vars = {
      AUTOMATION_LANES_ENABLED: organization,
      AUTOMATION_LANES_REPO_ENABLED: repository,
    };
    assert.equal(evaluate(condition, { vars }), starts, JSON.stringify(vars));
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
