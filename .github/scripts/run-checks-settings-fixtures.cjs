"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { commitFiles, git, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(REPO_ROOT, ".github/actions/resolve-run-checks-options");
const readYaml = (file) => parseWorkflow(fs.readFileSync(file, "utf8"));
const resolver = import(pathToFileURL(path.join(ACTION_DIR, "resolve.ts")).href);

const fixture = import(pathToFileURL(path.join(ACTION_DIR, "check-defaults-fixture.ts")).href);

const strictest = import("../actions/resolve-run-checks-options/strictest-settings.ts");

const settings = (checks) => JSON.stringify({ schemaVersion: 1, checks });
const runChecks = (options) => ({
  "automation.json": settings({ runChecks: options }),
});

function newRepository(files) {
  const dir = makeTemporaryDirectory("run-checks-base-");
  git(dir, "init", "--quiet", "-b", "main");
  commitFiles(dir, files);
  return dir;
}

async function resolveChange(baseFiles, headFiles, params = {}) {
  const dir = newRepository(baseFiles);
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFiles(dir, headFiles);
  const { resolveRunChecks } = await resolver;
  const { CHECK_DEFAULTS_FIXTURE: checkDefaults } = await fixture;
  return resolveRunChecks({
    rootDir: dir,
    baseRef: "main",
    checkDefaults,
    ...params,
  });
}

async function changedOutput(key, baseFiles, headFiles) {
  const { outputs } = await resolveChange(baseFiles, headFiles);
  return outputs[key];
}

const staticAnalysis = (outputs) => JSON.parse(outputs["repo-code-static-analysis-options-json"]);

module.exports = {
  ACTION_DIR,
  REPO_ROOT,
  changedOutput,
  newRepository,
  readYaml,
  resolveChange,
  runChecks,
  settings,
  staticAnalysis,
  strictest,
};
