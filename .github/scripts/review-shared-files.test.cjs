"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTION = "$/.github/actions/download-shared-files";
const SCRIPT = "agent-stage-describe-shared-files.sh";
const DISPATCH = path.join(__dirname, "../actions/run-automation-script/dispatch-bash.sh");
const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));

const agentSteps = readYaml("workflows/_execute-agent.yml").jobs["run-agent"].steps;
const download = agentSteps.find(({ uses }) => uses === ACTION);
const tell = agentSteps.find((step) => step.with?.script === SCRIPT);

test("every stage gets the shared files with its checkout, with or without a shell", () => {
  const checkout = agentSteps.findIndex(({ name }) => name === "Check out target repository");
  assert.ok(checkout >= 0);
  assert.ok(agentSteps.indexOf(download) > checkout);
  assert.equal(agentSteps[checkout].if, undefined);
  assert.equal(download.if, undefined);
});

test("a target chosen by the pull request cannot reach the trusted context folder", () => {
  const cleared = agentSteps.findIndex(({ run }) => run === "rm -rf .automation-context");
  assert.ok(cleared > agentSteps.indexOf(download));
});

test("a failure around the shared files does not stop the agent", () => {
  const context = readYaml("actions/collect-pr-review-context/action.yml").runs.steps;
  const compare = context.find(({ uses }) => uses === ACTION);
  for (const step of [download, compare, tell]) assert.equal(step["continue-on-error"], true);
});

function tellAgent(outcome, found) {
  const steps = { "shared-files": { outcome, outputs: { found } } };
  if (!evaluate(tell.if, { steps })) return null;
  const checkout = makeTemporaryDirectory("agent-shared-files-");
  execFileSync("bash", [DISPATCH], {
    cwd: checkout,
    env: {
      ...process.env,
      AUTOMATION_SCRIPT: tell.with.script,
      SHARED_FILES_OUTCOME: evaluate(tell.env.SHARED_FILES_OUTCOME, { steps }),
    },
  });
  return fs.readFileSync(path.join(checkout, ".automation-context/shared-files.md"), "utf8");
}

test("the agent learns where the shared files are, or that they are missing", () => {
  assert.match(tellAgent("success", "true"), /are in the folder/u);
  assert.match(tellAgent("failure", "true"), /are missing or incomplete/u);
  assert.match(tellAgent("failure", undefined), /are missing or incomplete/u);
  assert.equal(tellAgent("success", "false"), null);
  assert.equal(tellAgent("skipped", undefined), null);
});
