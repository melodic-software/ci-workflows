"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(REPO_ROOT, ".github/actions/resolve-run-checks-options");
const readYaml = (file) => parseWorkflow(fs.readFileSync(file, "utf8"));
const resolver = import(pathToFileURL(path.join(ACTION_DIR, "resolve.ts")).href);

const fixture = import(pathToFileURL(path.join(ACTION_DIR, "check-defaults-fixture.ts")).href);

const strictest = import("../actions/resolve-run-checks-options/strictest-settings.ts");

const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

const settings = (checks) => JSON.stringify({ schemaVersion: 1, checks });
const runChecks = (options) => ({
  "automation.json": settings({ runChecks: options }),
});

function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.rmSync(file, { force: true });
    if (content === null) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === "string") fs.writeFileSync(file, content);
    else fs.symlinkSync(content.symlink, file);
  }
}

function commit(dir, files) {
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "--allow-empty", "-m", "change");
}

function newRepository(files) {
  const dir = makeTemporaryDirectory("run-checks-base-");
  git(dir, "init", "--quiet", "-b", "main");
  commit(dir, files);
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
  GIT_ENV,
  REPO_ROOT,
  changedOutput,
  commit,
  git,
  newRepository,
  readYaml,
  resolveChange,
  runChecks,
  settings,
  staticAnalysis,
  strictest,
};
