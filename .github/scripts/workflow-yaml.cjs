"use strict";

const path = require("node:path");

const { loadStandardsEngine, loadStandardsEngineFromRoot } = require("./load-standards-engine.cjs");

const STANDARDS_ENGINES_ROOT = path.join(__dirname, "standards-engines");
const WORKFLOW_YAML_STANDARDS_REL_PATH = path.join(
  "components",
  "github-actions-conventions",
  "workflow-yaml.mjs",
);
const WORKFLOW_YAML_SYNCED_REL_PATH = path.join("github-actions-conventions", "workflow-yaml.mjs");

const loaded =
  loadStandardsEngine(process.env, WORKFLOW_YAML_STANDARDS_REL_PATH) ??
  loadStandardsEngineFromRoot(STANDARDS_ENGINES_ROOT, WORKFLOW_YAML_SYNCED_REL_PATH);
if (loaded === null) {
  throw new Error(
    `Unable to load workflow-yaml engine from ${path.join(STANDARDS_ENGINES_ROOT, WORKFLOW_YAML_SYNCED_REL_PATH)}`,
  );
}

const { WorkflowYamlError, parseWorkflow, parseWorkflowDocument, readJobLines } = loaded.engine;

module.exports = Object.freeze({
  WorkflowYamlError,
  parseWorkflow,
  parseWorkflowDocument,
  readJobLines,
});
