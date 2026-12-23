"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");
const ACTIONS = path.join(".github", "actions");
const LITERAL = /^\d/u;

function read(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function nodeLiterals(action) {
  const steps = action.runs?.steps ?? [];
  const candidates = [
    ["inputs.node-version.default", action.inputs?.["node-version"]?.default],
    ...steps.flatMap((step, index) => [
      [`steps[${index}].with.node-version`, step.with?.["node-version"]],
      [`steps[${index}].env.NODE_VERSION`, step.env?.NODE_VERSION],
    ]),
  ];
  return candidates.filter(([, value]) => LITERAL.test(String(value ?? "")));
}

test("no action holds a Node version that .node-version already pins", () => {
  assert.match(read(".node-version").trim(), /^\d+\.\d+\.\d+$/u);

  const found = fs
    .globSync(path.join(ACTIONS, "**", "action.yml"), { cwd: repoRoot })
    .flatMap((file) =>
      nodeLiterals(parseWorkflow(read(file))).map(
        ([key, value]) => `${file}: ${key} is ${value}`,
      ),
    );
  assert.deepEqual(
    found,
    [],
    `${found.join("\n")}\nThese repeat the version that .node-version pins, so a standards sync of that file leaves them behind. Fix: delete the value and use $/.github/actions/setup-pinned-node, which reads .node-version when its node-version input is empty. Updating the number to match is not a fix.`,
  );
});

test("a Node version written back into an action is found", () => {
  assert.deepEqual(
    nodeLiterals({
      inputs: { "node-version": { default: "1.2.3" } },
      runs: {
        steps: [
          { with: { "node-version": 24 } },
          { env: { NODE_VERSION: "1.2.3" } },
          { with: { "node-version": "$" + "{{ inputs.node-version }}" } },
        ],
      },
    }),
    [
      ["inputs.node-version.default", "1.2.3"],
      ["steps[0].with.node-version", 24],
      ["steps[1].env.NODE_VERSION", "1.2.3"],
    ],
  );
});

test("the actions that set up Node pass their input to setup-pinned-node", () => {
  for (const name of ["biome", "check-graphql-operations", "markdownlint"]) {
    const action = parseWorkflow(read(path.join(ACTIONS, name, "action.yml")));
    const [setup] = action.runs.steps;
    assert.equal(setup.uses, "$/.github/actions/setup-pinned-node", name);
    assert.equal(action.inputs["node-version"].default, "", name);
  }
});
