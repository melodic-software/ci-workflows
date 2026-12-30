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
const contexts = (eventName, login = "dependabot[bot]") => ({
  github: {
    event_name: eventName,
    event: { workflow_run: { head_sha: HEAD, actor: { login } } },
  },
});

test("the finished checks of a bot's version update start the review", () => {
  assert.deepEqual(review.on.workflow_run, {
    workflows: ["PR Require Checks"],
    types: ["completed"],
    branches: ["dependabot/**", "version-bump/**"],
  });
});

test("every trigger goes through the shared resolver, and only while both lane switches are on", () => {
  const resolver = review.jobs["resolve-review-trigger"];
  const { if: condition, permissions, uses, with: inputs } = resolver;
  assert.equal(resolver.needs, undefined);
  assert.equal(uses, "$/.github/workflows/pr-review-resolve-trigger.yml");
  assert.deepEqual(permissions, { actions: "read", "pull-requests": "read" });
  assert.deepEqual(inputs, {
    "pr-number": `\${{ inputs['pr-number'] }}`,
    "head-sha": `\${{ inputs['head-sha'] }}`,
  });
  assert.match(condition, /!cancelled\(\)/u);
  for (const [organization, repository, starts] of [
    ["true", "true", true],
    ["true", "false", false],
    ["false", "true", false],
  ]) {
    const vars = {
      AUTOMATION_LANES_ENABLED: organization,
      AUTOMATION_LANES_REPO_ENABLED: repository,
    };
    const github = { event_name: "workflow_run", event: {} };
    assert.equal(evaluate(condition, { vars, github }), starts, JSON.stringify(vars));
  }
});

test("review options forward the dispatch trace and default to an empty trace for automatic runs", () => {
  const options = review.jobs["review-pull-request"].with["options-json"];
  const render = (inputs, vars, outputs) => {
    const needs = { "resolve-review-trigger": { outputs } };
    return JSON.parse(evaluate(options, { inputs, vars, needs }));
  };
  const defaults = {
    stage: "all",
    role: "reviews",
    "config-path": "automation.json",
    "broker-url": "",
    "broker-audience": "",
    traceparent: "",
  };
  assert.deepEqual(render({}, {}, {}), defaults);
  const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
  const vars = { LANES_BROKER_URL: "https://broker.example", LANES_BROKER_AUDIENCE: 'a"b' };
  assert.deepEqual(render({ stage: "code-review" }, vars, { traceparent }), {
    ...defaults,
    stage: "code-review",
    "broker-url": vars.LANES_BROKER_URL,
    "broker-audience": vars.LANES_BROKER_AUDIENCE,
    traceparent,
  });
});

test("the run title names the head commit, which the once-per-commit rule reads", () => {
  const title = review["run-name"];
  assert.equal(evaluate(title, contexts("workflow_run")), `Dependabot review ${HEAD}`);
  assert.equal(
    evaluate(title, contexts("workflow_run", "melodic-release[bot]")),
    `PR review ${HEAD}`,
  );
  assert.equal(evaluate(title, contexts("pull_request")), "");
});
