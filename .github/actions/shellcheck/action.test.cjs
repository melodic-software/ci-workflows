"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { evaluate } = require("../../scripts/actions-expression.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const { steps } = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"),
).runs;

function stepsThatRun(found) {
  const outputs = {
    scripts: { outputs: { found } },
    "shellcheck-local": { outputs: {} },
    "shellcheck-cache": { outputs: {} },
  };
  if (found === "true") {
    outputs["shellcheck-local"].outputs = {
      "should-restore": "true",
      "should-save": "true",
    };
  }
  return steps
    .filter(
      (step) =>
        step.if === undefined ||
        evaluate(step.if, {
          inputs: { "options-json": "{}" },
          steps: outputs,
        }),
    )
    .map(({ name }) => name);
}

test("a repository without shell scripts never prepares ShellCheck", () => {
  assert.deepEqual(stepsThatRun(""), ["Look for shell scripts"]);
});

test("a repository with shell scripts restores, installs, saves and runs ShellCheck", () => {
  assert.deepEqual(stepsThatRun("true"), [
    "Look for shell scripts",
    "Check local ShellCheck release asset",
    "Restore ShellCheck release asset",
    "Install ShellCheck",
    "Save ShellCheck release asset",
    "Run ShellCheck",
  ]);
});

test("the search looks for the same scripts as the run", () => {
  const settingsOf = (name) => steps.find((step) => step.name === name).env;
  const search = settingsOf("Look for shell scripts");
  const run = settingsOf("Run ShellCheck");
  assert.deepEqual(
    Object.keys(run)
      .filter((name) => run[name] !== search[name])
      .sort(),
    ["BASE_SETTINGS", "BASE_SHA", "EVENT_NAME", "FIND_ONLY", "GH_TOKEN"],
  );
  assert.equal(search.FIND_ONLY, "true");
  assert.equal(run.FIND_ONLY, "false");
});
