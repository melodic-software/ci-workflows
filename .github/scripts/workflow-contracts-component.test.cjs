"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const {
  currentPolicyName,
  workflowContractsComponent,
  workflowContractsPolicy,
} = require("./workflow-contracts-component.cjs");

test("the folder that standards ships is used, the new name first, and the new name without one", () => {
  for (const [folders, expected] of [
    [["workflow-contracts"], "workflow-contracts"],
    [["runner-policy"], "runner-policy"],
    [["runner-policy", "workflow-contracts"], "workflow-contracts"],
    [[], "workflow-contracts"],
  ]) {
    const standardsRoot = makeTemporaryDirectory("workflow-contracts-");
    for (const folder of folders) {
      writeFiles(standardsRoot, { [`components/${folder}/policy.json`]: "{}" });
    }
    assert.equal(workflowContractsComponent(standardsRoot), expected);
    assert.equal(workflowContractsPolicy(standardsRoot), `components/${expected}/policy.json`);
  }
  assert.equal(workflowContractsComponent(""), "workflow-contracts");
});

test("the former policy id means the new one, and every other name stays as it is", () => {
  assert.equal(currentPolicyName("runner-policy"), "workflow-contracts");
  assert.equal(currentPolicyName("workflow-contracts"), "workflow-contracts");
  assert.equal(currentPolicyName("concurrency-policy"), "concurrency-policy");
});
