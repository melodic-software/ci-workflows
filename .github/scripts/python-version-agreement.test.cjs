"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function inputDefault(actionName, inputName) {
  const { inputs } = parseWorkflow(
    read(path.join(".github", "actions", actionName, "action.yml")),
  );
  const input = inputs?.[inputName];
  assert.ok(input, `missing ${actionName} input ${inputName}`);
  assert.ok(input.default, `missing ${actionName} inputs.${inputName}.default`);
  return input.default;
}

test("Python action defaults are the same exact patch release", () => {
  const actionNames = [
    "ruff",
    "pyright",
    "check-jsonschema",
    "check-comment-lint",
  ];
  const versions = actionNames.map((name) =>
    inputDefault(name, "python-version"),
  );

  for (const [index, version] of versions.entries()) {
    assert.match(
      version,
      /^\d+\.\d+\.\d+$/u,
      `${actionNames[index]} must pin an exact Python patch release`,
    );
  }
  assert.equal(new Set(versions).size, 1, "Python action defaults must agree");

  const pyrightConfig = JSON.parse(
    read(path.join("fixtures", "python", "good", "pyrightconfig.json")),
  );
  assert.equal(
    pyrightConfig.pythonVersion,
    versions[0].split(".").slice(0, 2).join("."),
    "Pyright's language target must match the runtime major/minor",
  );
});
