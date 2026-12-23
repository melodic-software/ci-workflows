"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const action = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "..", "actions", "dotnet-build", "action.yml"),
    "utf8",
  ),
);

function setupDotnetInputs(callerInputs = {}) {
  const inputs = Object.fromEntries(
    Object.entries(action.inputs).map(([name, { default: value }]) => [
      name,
      callerInputs[name] ?? value,
    ]),
  );
  const setup = action.runs.steps.find((step) => step.id === "setup-dotnet");
  return Object.fromEntries(
    Object.entries(setup.with).map(([name, value]) => {
      const expression = value
        .replace(/^\$\{\{(.*)\}\}$/u, "$1")
        .replace(/inputs\.([\w-]+)/gu, "inputs['$1']");
      return [name, String(vm.runInNewContext(expression, { inputs }))];
    }),
  );
}

for (const [name, callerInputs, expected] of [
  ["no cache by default", {}, { cache: "false", path: "" }],
  [
    "no cache for a path alone",
    { "cache-dependency-path": "src/packages.lock.json" },
    { cache: "false", path: "" },
  ],
  [
    "a cache keyed by every lock file",
    { cache: "true" },
    { cache: "true", path: "**/packages.lock.json" },
  ],
  [
    "a cache keyed by the caller's path",
    { cache: "true", "cache-dependency-path": "src/packages.lock.json" },
    { cache: "true", path: "src/packages.lock.json" },
  ],
]) {
  test(`dotnet-build passes ${name} to setup-dotnet`, () => {
    const passed = setupDotnetInputs(callerInputs);
    assert.deepEqual(
      { cache: passed.cache, path: passed["cache-dependency-path"] },
      expected,
    );
  });
}
