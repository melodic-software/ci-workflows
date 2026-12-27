"use strict";

const path = require("node:path");

const { loadStandardsEngine, loadStandardsEngineFromRoot } = require("./load-standards-engine.cjs");

const STANDARDS_ENGINES_ROOT = path.join(__dirname, "standards-engines");
const ACTIONS_LOCK_ENGINE_REL_PATH = path.join(
  "components",
  "actions-lock",
  "verify-actions-lock.mjs",
);
const ACTIONS_LOCK_SYNCED_REL_PATH = path.join("actions-lock", "verify-actions-lock.mjs");

const loadedSynced = loadStandardsEngineFromRoot(
  STANDARDS_ENGINES_ROOT,
  ACTIONS_LOCK_SYNCED_REL_PATH,
);
if (loadedSynced === null) {
  throw new Error(
    `Unable to load verify-actions-lock engine from ${path.join(STANDARDS_ENGINES_ROOT, ACTIONS_LOCK_SYNCED_REL_PATH)}`,
  );
}
const syncedEngine = loadedSynced.engine;

function verifyActionsLock(options) {
  const { standardsRoot = "", ...localOptions } = options;
  const delegated = loadStandardsEngineFromRoot(standardsRoot, ACTIONS_LOCK_ENGINE_REL_PATH);
  return (delegated?.engine ?? syncedEngine).verifyActionsLock(localOptions);
}

function main(argv = process.argv.slice(2), env = process.env) {
  const delegated = loadStandardsEngine(env, ACTIONS_LOCK_ENGINE_REL_PATH);
  return (delegated?.engine ?? syncedEngine).main(argv, env);
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = Object.freeze({
  DEFAULT_LOCKFILE_PATH: syncedEngine.DEFAULT_LOCKFILE_PATH,
  LOCKFILE_VERSION: syncedEngine.LOCKFILE_VERSION,
  SHA_REF: syncedEngine.SHA_REF,
  collectExternalActions: syncedEngine.collectExternalActions,
  flattenSteps: syncedEngine.flattenSteps,
  formatErrorAnnotation: syncedEngine.formatErrorAnnotation,
  listEligibleWorkflows: syncedEngine.listEligibleWorkflows,
  listWorkflowFiles: syncedEngine.listWorkflowFiles,
  main,
  normalizeActionKey: syncedEngine.normalizeActionKey,
  parseCliOptions: syncedEngine.parseCliOptions,
  verifyActionsLock,
});
