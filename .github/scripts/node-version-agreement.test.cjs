"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repoRoot = path.join(__dirname, "..", "..");
const ACTIONS = path.join(".github", "actions");
const LITERAL = /\bv?\d/u;
const INPUT = "$" + "{{ inputs.node-version }}";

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
    `${found.join("\n")}\nThese repeat the version that .node-version pins, so a standards sync of that file leaves them behind. Fix: set an input default to '', pass that input on to $/.github/actions/setup-pinned-node, and delete a version anywhere else; that action reads .node-version when its node-version input is empty. Updating the number to match is not a fix.`,
  );
});

test("a Node version written back into an action is found", () => {
  const fallback = "$" + "{{ inputs.node-version || '1.2.3' }}";
  assert.deepEqual(
    nodeLiterals({
      inputs: { "node-version": { default: "1.2.3" } },
      runs: {
        steps: [
          { with: { "node-version": 24 } },
          { env: { NODE_VERSION: "1.2.3" } },
          { with: { "node-version": "v1.2.3" } },
          { with: { "node-version": fallback } },
          { with: { "node-version": INPUT } },
        ],
      },
    }),
    [
      ["inputs.node-version.default", "1.2.3"],
      ["steps[0].with.node-version", 24],
      ["steps[1].env.NODE_VERSION", "1.2.3"],
      ["steps[2].with.node-version", "v1.2.3"],
      ["steps[3].with.node-version", fallback],
    ],
  );
});

test("the actions that set up Node pass their input to setup-pinned-node", () => {
  for (const name of ["biome", "check-graphql-operations", "markdownlint"]) {
    const file = path.join(ACTIONS, name, "action.yml");
    const action = parseWorkflow(read(file));
    const [setup] = action.runs.steps;
    assert.deepEqual(
      {
        "runs.steps[0].uses": setup.uses,
        "runs.steps[0].with.node-version": setup.with?.["node-version"],
        "inputs.node-version.default":
          action.inputs["node-version"].default ?? "",
      },
      {
        "runs.steps[0].uses": "$/.github/actions/setup-pinned-node",
        "runs.steps[0].with.node-version": INPUT,
        "inputs.node-version.default": "",
      },
      `${file}: the first step must set up Node with the caller's version, or with .node-version when the caller passes none. Fix: give the keys above the expected values. Removing ${name} from this test is not a fix.`,
    );
  }
});
