"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const repositoryRoot = path.join(__dirname, "..", "..");

const COMPOSITE_PATH = ".github/actions/report-lane-outcome/action.yml";

const workflowsDir = path.join(repositoryRoot, ".github", "workflows");
const LANES = fs
  .readdirSync(workflowsDir)
  .filter(
    (name) =>
      name.endsWith(".yml") &&
      fs
        .readFileSync(path.join(workflowsDir, name), "utf8")
        .includes("uses: $/.github/actions/report-lane-outcome"),
  )
  .sort();

test("lane discovery finds the outcome composite's consumers", () => {
  assert.ok(
    LANES.length >= 2,
    `expected at least the intake and review lanes, found: ${LANES.join(", ")}`,
  );
  assert.ok(
    LANES.includes("intake-triage.yml") && LANES.includes("pr-review-cli.yml"),
    `known consumers missing from discovery: ${LANES.join(", ")}`,
  );
});

const laneSource = (lane) =>
  fs.readFileSync(path.join(workflowsDir, lane), "utf8");

function declaredOutputs(actionYaml) {
  const block = actionYaml.slice(
    actionYaml.indexOf("\noutputs:") + 1,
    actionYaml.indexOf("\nruns:"),
  );
  return new Set(
    [...block.matchAll(/^ {2}([\w-]+):/gmu)].map((match) => match[1]),
  );
}

const consumedOutputs = (workflow) =>
  new Set(
    [...workflow.matchAll(/steps\.review-outcome\.outputs\.([\w-]+)/gu)].map(
      (match) => match[1],
    ),
  );

const declared = declaredOutputs(
  fs.readFileSync(path.join(repositoryRoot, COMPOSITE_PATH), "utf8"),
);

for (const lane of LANES) {
  const consumed = consumedOutputs(laneSource(lane));

  test(`${lane}: every consumed outcome output is declared by the composite's source`, () => {
    assert.ok(consumed.size > 0, "the lane must consume outcome outputs");
    for (const name of consumed) {
      assert.ok(
        declared.has(name),
        `${lane} reads steps.review-outcome.outputs.${name}, which ${COMPOSITE_PATH} does not declare`,
      );
    }
  });
}
