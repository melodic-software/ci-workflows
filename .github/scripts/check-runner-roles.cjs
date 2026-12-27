"use strict";

const path = require("node:path");

const { loadStandardsModule, loadStandardsModuleFromRoot } = require("./load-standards-module.cjs");

const STANDARDS_MODULES_ROOT = path.join(__dirname, "standards-engines");
const RUNNER_ROLES_MODULE_REL_PATH = path.join(
  "components",
  "runner-roles",
  "check-runner-roles.mjs",
);
const RUNNER_ROLES_SYNCED_REL_PATH = path.join("runner-roles", "check-runner-roles.mjs");

const loadedSynced = loadStandardsModuleFromRoot(
  STANDARDS_MODULES_ROOT,
  RUNNER_ROLES_SYNCED_REL_PATH,
);
if (loadedSynced === null) {
  throw new Error(
    `Unable to load check-runner-roles module from ${path.join(STANDARDS_MODULES_ROOT, RUNNER_ROLES_SYNCED_REL_PATH)}`,
  );
}
const syncedModule = loadedSynced.module;
const ROLES = syncedModule.loadRunnerRolesCatalog().roles;

function loadRunnerRolesCatalog(options = {}) {
  const { standardsRoot = "" } = options;
  const delegated = loadStandardsModuleFromRoot(standardsRoot, RUNNER_ROLES_MODULE_REL_PATH);
  return (delegated?.module ?? syncedModule).loadRunnerRolesCatalog(options);
}

function checkRunnerRoles(options) {
  const { standardsRoot = "" } = options;
  const delegated = loadStandardsModuleFromRoot(standardsRoot, RUNNER_ROLES_MODULE_REL_PATH);
  return (delegated?.module ?? syncedModule).checkRunnerRoles(options);
}

function main(env = process.env, log = (line) => process.stdout.write(`${line}\n`), argv = []) {
  const delegated = loadStandardsModule(env, RUNNER_ROLES_MODULE_REL_PATH);
  const runnerRoles = delegated?.module ?? syncedModule;
  const delegatedEnv = {
    ...env,
    ...(delegated?.fromAmbient ? { INPUT_STANDARDS_ROOT: delegated.standardsRoot } : {}),
    ...(env.INPUT_VARIABLES === undefined ? { INPUT_VARIABLES: "" } : {}),
  };
  return runnerRoles.main(argv, delegatedEnv, log);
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
