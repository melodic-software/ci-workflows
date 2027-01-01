"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluateTemplate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const review = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "../workflows/on-pull-request-review.yml"), "utf8"),
);

test("a review starts from the file on main when the checks have passed, also for Dependabot", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["completed"],
  });
  const startsFromTheBranch = ["opened", "synchronize", "reopened"];
  assert.deepEqual(
    review.on.pull_request.types.filter((type) => startsFromTheBranch.includes(type)),
    [],
  );
});

test("the run title names the head commit, which the once-per-commit rule reads", () => {
  const titleOf = (login) =>
    evaluateTemplate(review["run-name"], {
      github: { event: { workflow_run: { head_sha: HEAD, actor: { login } } } },
      inputs: {},
    });
  assert.equal(titleOf("dependabot[bot]"), `Dependabot review ${HEAD}`);
  assert.equal(titleOf("maintainer"), `PR review ${HEAD}`);
});
