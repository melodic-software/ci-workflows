"use strict";

const path = require("node:path");

const { loadStandardsModule, loadStandardsModuleFromRoot } = require("./load-standards-module.cjs");

const STANDARDS_MODULES_ROOT = path.join(__dirname, "standards-engines");
const WORKFLOW_YAML_STANDARDS_REL_PATH = path.join(
  "components",
  "github-actions-conventions",
  "workflow-yaml.mjs",
);
const WORKFLOW_YAML_SYNCED_REL_PATH = path.join("github-actions-conventions", "workflow-yaml.mjs");

const loaded =
  loadStandardsModule(process.env, WORKFLOW_YAML_STANDARDS_REL_PATH) ??
  loadStandardsModuleFromRoot(STANDARDS_MODULES_ROOT, WORKFLOW_YAML_SYNCED_REL_PATH);
if (loaded === null) {
  throw new Error(
    `Unable to load workflow-yaml module from ${path.join(STANDARDS_MODULES_ROOT, WORKFLOW_YAML_SYNCED_REL_PATH)}`,
  );
}

const { WorkflowYamlError, parseWorkflow, parseWorkflowDocument, readJobLines } = loaded.module;

module.exports = Object.freeze({
  WorkflowYamlError,
  parseWorkflow,
  parseWorkflowDocument,
  readJobLines,
});
