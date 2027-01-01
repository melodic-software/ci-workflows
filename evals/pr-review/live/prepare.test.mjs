import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import workflowYaml from "#scripts/workflow-yaml";

import { planPreparation, toLogLines } from "./prepare.mjs";

const ALWAYS = ["agent-stage-exclude-context.sh", "install.sh tools", "install.sh git-hooks"];

const scriptsOf = (files) =>
  planPreparation(files).map(([script, ...args]) => [path.basename(script), ...args].join(" "));

test("a checkout gets only the packages and files that it asks for", () => {
  assert.deepEqual(scriptsOf(["README.md"]), ALWAYS);
  assert.deepEqual(scriptsOf(["package-lock.json"]), ALWAYS.toSpliced(2, 0, "npm.sh"));
  assert.deepEqual(scriptsOf(["go.sum"]), ALWAYS.toSpliced(2, 0, "go.sh"));
});

test("each line of a preparation names its case and cannot give the runner a command", () => {
  const output = "added 3 packages\na ##[add-mask]x\r::error::forged\r\n\n::warning::no gh\n";
  assert.equal(
    toLogLines("tools-226", output),
    [
      "tools-226 | added 3 packages",
      String.raw`tools-226 | a ##\[add-mask]x`,
      "tools-226 | ::error::forged",
      "tools-226 | ::warning::no gh",
      "",
    ].join("\n"),
  );
});

test("the steps run in the order of the real verification", () => {
  const files = ["shared-files.json", "web/package-lock.json", "go.sum"];
  const own = planPreparation(files);
  for (const [script] of own) assert.ok(fs.existsSync(path.join(BUNDLED_ROOT, script)), script);
  const workflow = fs.readFileSync(
    path.join(BUNDLED_ROOT, ".github/workflows/_execute-agent.yml"),
    "utf8",
  );
  const steps = workflowYaml
    .parseWorkflow(workflow)
    .jobs["run-agent"].steps.map((step) => JSON.stringify([step.uses, step.with]));
  const marks = [
    "/download-shared-files",
    "agent-stage-exclude-context.sh",
    "agent-stage-describe-shared-files.sh",
    "/setup-check-tools",
    "/install-agent-packages",
    "/install-agent-packages",
    '"part":"git-hooks"',
  ];
  const positions = marks.map((mark) => steps.findIndex((step) => step.includes(mark)));
  assert.equal(own.length, marks.length);
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(
    positions,
    positions.toSorted((a, b) => a - b),
  );
});
