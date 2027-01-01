import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import workflowYaml from "#scripts/workflow-yaml";

import { planPreparation } from "./prepare.mjs";

const scriptsOf = (files, tools = []) =>
  planPreparation(files, tools).map(([script]) => path.basename(script));

test("a checkout gets only the packages and files that it asks for", () => {
  assert.deepEqual(scriptsOf(["README.md"]), ["agent-stage-exclude-context.sh"]);
  assert.deepEqual(scriptsOf(["package-lock.json"]), ["agent-stage-exclude-context.sh", "npm.sh"]);
  assert.deepEqual(scriptsOf(["go.sum"]), ["agent-stage-exclude-context.sh", "go.sh"]);
});

test("the steps run in the order of the real verification", () => {
  const files = ["shared-files.json", "web/package-lock.json", "go.sum"];
  const own = planPreparation(files, ["biome"]);
  for (const [script] of own) assert.ok(fs.existsSync(path.join(BUNDLED_ROOT, script)), script);
  const workflow = fs.readFileSync(
    path.join(BUNDLED_ROOT, ".github/workflows/_execute-agent.yml"),
    "utf8",
  );
  const steps = workflowYaml
    .parseWorkflow(workflow)
    .jobs["run-agent"].steps.map((step) => JSON.stringify([step.uses, step.with]));
  const marks = [
    "ensure-check-tools",
    "/download-shared-files",
    "agent-stage-exclude-context.sh",
    "agent-stage-describe-shared-files.sh",
    "/install-agent-packages",
    "/install-agent-packages",
  ];
  const positions = marks.map((mark) => steps.findIndex((step) => step.includes(mark)));
  assert.equal(own.length, marks.length);
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(
    positions,
    positions.toSorted((a, b) => a - b),
  );
});
