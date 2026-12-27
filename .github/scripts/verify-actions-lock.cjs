"use strict";

const path = require("node:path");

const { loadStandardsModule, loadStandardsModuleFromRoot } = require("./load-standards-module.cjs");

const STANDARDS_MODULES_ROOT = path.join(__dirname, "standards-engines");
const ACTIONS_LOCK_MODULE_REL_PATH = path.join(
  "components",
  "actions-lock",
  "verify-actions-lock.mjs",
);
const ACTIONS_LOCK_SYNCED_REL_PATH = path.join("actions-lock", "verify-actions-lock.mjs");

const loadedSynced = loadStandardsModuleFromRoot(
  STANDARDS_MODULES_ROOT,
  ACTIONS_LOCK_SYNCED_REL_PATH,
);
if (loadedSynced === null) {
  throw new Error(
    `Unable to load verify-actions-lock module from ${path.join(STANDARDS_MODULES_ROOT, ACTIONS_LOCK_SYNCED_REL_PATH)}`,
  );
}
const syncedModule = loadedSynced.module;

function verifyActionsLock(options) {
  const { standardsRoot = "", ...localOptions } = options;
  const delegated = loadStandardsModuleFromRoot(standardsRoot, ACTIONS_LOCK_MODULE_REL_PATH);
  return (delegated?.module ?? syncedModule).verifyActionsLock(localOptions);
}

function main(argv = process.argv.slice(2), env = process.env) {
  const delegated = loadStandardsModule(env, ACTIONS_LOCK_MODULE_REL_PATH);
  return (delegated?.module ?? syncedModule).main(argv, env);
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = Object.freeze({
  DEFAULT_LOCKFILE_PATH: syncedModule.DEFAULT_LOCKFILE_PATH,
  LOCKFILE_VERSION: syncedModule.LOCKFILE_VERSION,
  SHA_REF: syncedModule.SHA_REF,
  collectExternalActions: syncedModule.collectExternalActions,
  flattenSteps: syncedModule.flattenSteps,
  formatErrorAnnotation: syncedModule.formatErrorAnnotation,
  listEligibleWorkflows: syncedModule.listEligibleWorkflows,
  listWorkflowFiles: syncedModule.listWorkflowFiles,
  main,
  normalizeActionKey: syncedModule.normalizeActionKey,
  parseCliOptions: syncedModule.parseCliOptions,
  verifyActionsLock,
});
