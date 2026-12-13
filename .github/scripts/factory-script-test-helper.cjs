"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const ACTION_DIR = path.resolve(
  __dirname,
  "..",
  "actions",
  "run-factory-script",
);
const ACTION_FILE = path.join(ACTION_DIR, "action.yml");

let cachedWrapperScript = null;
let cachedBashWrapperScript = null;

function loadWrapperScript() {
  if (cachedWrapperScript === null) {
    const doc = parseWorkflow(fs.readFileSync(ACTION_FILE, "utf8"));
    const jsStep = doc.runs?.steps?.find((s) => s.id === "js");
    assert.ok(
      jsStep?.with?.script,
      "run-factory-script action must define js step script",
    );
    cachedWrapperScript = jsStep.with.script;
  }
  return cachedWrapperScript;
}

function loadBashWrapperScript() {
  if (cachedBashWrapperScript === null) {
    const doc = parseWorkflow(fs.readFileSync(ACTION_FILE, "utf8"));
    const bashStep = doc.runs?.steps?.find((s) => s.id === "bash");
    assert.ok(
      bashStep?.run,
      "run-factory-script action must define bash step run script",
    );
    cachedBashWrapperScript = bashStep.run;
  }
  return cachedBashWrapperScript;
}

function assertFactoryScriptStep(step) {
  assert.equal(
    step?.uses,
    `$/.github/actions/run-factory-script`,
    `step "${step?.name || step?.id || "<unnamed>"}" must delegate to $/.github/actions/run-factory-script`,
  );
  assert.equal(
    typeof step?.with?.script,
    "string",
    `step "${step?.name || step?.id || "<unnamed>"}" must pass with.script`,
  );
}

async function runFactoryScriptStep(step, { github, context, core, env = {} }) {
  assertFactoryScriptStep(step);
  const previous = {};
  const merged = {
    ACTION_PATH: ACTION_DIR,
    FACTORY_SCRIPT: step.with.script,
    ...env,
  };
  for (const [key, value] of Object.entries(merged)) {
    previous[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = String(value);
    }
  }
  try {
    const fn = new AsyncFunction(
      "require",
      "github",
      "context",
      "core",
      loadWrapperScript(),
    );
    await fn(require, github, context, core);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function runFactoryBashStep(step, { cwd, env = {} } = {}) {
  assertFactoryScriptStep(step);
  assert.equal(
    step?.with?.runner,
    "bash",
    `step "${step?.name || step?.id || "<unnamed>"}" must set with.runner: bash`,
  );
  return spawnSync("bash", ["-c", loadBashWrapperScript()], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ...env,
      GITHUB_ACTION_PATH: ACTION_DIR,
      FACTORY_SCRIPT: step.with.script,
    },
  });
}

module.exports = {
  ACTION_DIR,
  loadBashWrapperScript,
  loadWrapperScript,
  runFactoryBashStep,
  runFactoryScriptStep,
};
