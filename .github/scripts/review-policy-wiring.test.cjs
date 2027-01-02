"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const read = (file) => parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
const expression = (text) => `${"$"}{{ ${text} }}`;
const CONFIG_PATH = expression("steps.opts.outputs.config-path");

test("a repair decides with the configured file and hands the resolved policy to its report", () => {
  const { outputs, steps } = read("workflows/unblock-pull-request.yml").jobs["resolve-unblock"];
  assert.equal(steps.find(({ id }) => id === "evaluate").with["config-path"], CONFIG_PATH);
  assert.equal(outputs["review-policy"], expression("steps.config.outputs.review-policy"));
  const publish = read("actions/publish-unblock-result/action.yml").runs.steps;
  const users = publish.filter(({ env }) => env?.MAX_ROUNDS);
  assert.deepEqual(
    users.map(({ env }) => env.REVIEW_POLICY),
    Array.from({ length: 2 }, () => expression("steps.opts.outputs.review-policy")),
  );
  const declared = read("actions/resolve-workflow-options/action.yml").outputs;
  assert.ok(declared["review-policy"]);
});

test("a review writes the values that differ into its run summary", () => {
  const { steps } = read("workflows/_resolve-pr-context.yml").jobs["resolve-pr-context"];
  const report = steps.find((step) => step.with?.command === "report-review-policy");
  assert.equal(report.with["config-path"], CONFIG_PATH);
  assert.equal(report.with["write-summary"], undefined);
  const checkout = steps.findIndex(({ name }) => name === "Check out trusted base branch");
  assert.ok(checkout >= 0 && checkout < steps.indexOf(report));
});
