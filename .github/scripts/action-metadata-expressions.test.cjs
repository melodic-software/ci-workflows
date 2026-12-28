"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const actionsRoot = path.join(__dirname, "..", "actions");

function expressionsInMetadataText(source) {
  const action = parseWorkflow(source);
  const found = [];
  const check = (location, value) => {
    if (typeof value === "string" && value.includes("${{")) {
      found.push(`${location}: ${value.trim()}`);
    }
  };
  check("name", action.name);
  check("description", action.description);
  for (const [id, input] of Object.entries(action.inputs ?? {})) {
    check(`inputs.${id}.description`, input?.description);
  }
  for (const [id, output] of Object.entries(action.outputs ?? {})) {
    check(`outputs.${id}.description`, output?.description);
  }
  return found;
}

test("no action's name or description holds an expression", () => {
  const checked = [];
  for (const dir of fs.readdirSync(actionsRoot)) {
    const file = path.join(actionsRoot, dir, "action.yml");
    if (!fs.existsSync(file)) continue;
    checked.push(dir);
    assert.deepEqual(
      expressionsInMetadataText(fs.readFileSync(file, "utf8")),
      [],
      `${dir}/action.yml: metadata text is not evaluated as an expression`,
    );
  }
  assert.ok(checked.length > 0, "no action.yml files were found");
});

test("expressions are rejected in metadata text and allowed in output values", () => {
  const expression = `\${{ github.workflow }}`;
  const action = `
name: ${expression}
description: ${expression}
inputs:
  source:
    description: ${expression}
outputs:
  result:
    description: ${expression}
    value: ${expression}
`;
  assert.deepEqual(
    expressionsInMetadataText(action).map((entry) => entry.split(":")[0]),
    ["name", "description", "inputs.source.description", "outputs.result.description"],
  );
});
