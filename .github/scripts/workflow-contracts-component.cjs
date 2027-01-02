"use strict";

const { existsSync } = require("node:fs");
const { join } = require("node:path");

const WORKFLOW_CONTRACTS = "workflow-contracts";
const FORMER_NAME = "runner-policy";
const NAMES = [WORKFLOW_CONTRACTS, FORMER_NAME];
const WORKFLOW_CONTRACTS_FILES = NAMES.map((name) => `.github/${name}.json`);

const currentPolicyName = (name) => (name === FORMER_NAME ? WORKFLOW_CONTRACTS : name);

function workflowContractsComponent(standardsRoot) {
  const shipped = NAMES.find(
    (name) => standardsRoot !== "" && existsSync(join(standardsRoot, "components", name)),
  );
  return shipped ?? WORKFLOW_CONTRACTS;
}

const workflowContractsPolicy = (standardsRoot) =>
  `components/${workflowContractsComponent(standardsRoot)}/policy.json`;

module.exports = Object.freeze({
  WORKFLOW_CONTRACTS,
  WORKFLOW_CONTRACTS_FILES,
  currentPolicyName,
  workflowContractsComponent,
  workflowContractsPolicy,
});
