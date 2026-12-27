"use strict";

const path = require("node:path");

const { loadStandardsEngine, loadStandardsEngineFromRoot } = require("./load-standards-engine.cjs");

const STANDARDS_ENGINES_ROOT = path.join(__dirname, "standards-engines");
const RUNNER_ROLES_ENGINE_REL_PATH = path.join(
  "components",
  "runner-roles",
  "check-runner-roles.mjs",
);
const RUNNER_ROLES_SYNCED_REL_PATH = path.join("runner-roles", "check-runner-roles.mjs");

const loadedSynced = loadStandardsEngineFromRoot(
  STANDARDS_ENGINES_ROOT,
  RUNNER_ROLES_SYNCED_REL_PATH,
);
if (loadedSynced === null) {
  throw new Error(
    `Unable to load check-runner-roles engine from ${path.join(STANDARDS_ENGINES_ROOT, RUNNER_ROLES_SYNCED_REL_PATH)}`,
  );
}
const syncedEngine = loadedSynced.engine;
const ROLES = syncedEngine.loadRunnerRolesCatalog().roles;

function loadRunnerRolesCatalog(options = {}) {
  const { standardsRoot = "" } = options;
  const delegated = loadStandardsEngineFromRoot(standardsRoot, RUNNER_ROLES_ENGINE_REL_PATH);
  return (delegated?.engine ?? syncedEngine).loadRunnerRolesCatalog(options);
}

function checkRunnerRoles(options) {
  const { standardsRoot = "" } = options;
  const delegated = loadStandardsEngineFromRoot(standardsRoot, RUNNER_ROLES_ENGINE_REL_PATH);
  return (delegated?.engine ?? syncedEngine).checkRunnerRoles(options);
}

function main(env = process.env, log = (line) => process.stdout.write(`${line}\n`), argv = []) {
  const delegated = loadStandardsEngine(env, RUNNER_ROLES_ENGINE_REL_PATH);
  const engine = delegated?.engine ?? syncedEngine;
  const delegatedEnv = {
    ...env,
    ...(delegated?.fromAmbient ? { INPUT_STANDARDS_ROOT: delegated.standardsRoot } : {}),
    ...(env.INPUT_VARIABLES === undefined ? { INPUT_VARIABLES: "" } : {}),
  };
  return engine.main(argv, delegatedEnv, log);
}

if (require.main === module) {
  process.exitCode = main(process.env, undefined, process.argv.slice(2));
}

module.exports = Object.freeze({
  ROLES,
  loadRunnerRolesCatalog,
  checkRunnerRoles,
  main,
});
