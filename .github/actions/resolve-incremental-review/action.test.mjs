import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import workflowYaml from "#scripts/workflow-yaml";

const readWorkflow = (file) =>
  workflowYaml.parseWorkflow(readFileSync(new URL(file, import.meta.url), "utf8"));

test("incremental review continues when the standards download fails", () => {
  const { steps } = readWorkflow("action.yml").runs;
  const standards = steps.find(({ id }) => id === "standards");
  const resolve = steps.find(({ id }) => id === "resolve");
  assert.ok(standards["continue-on-error"]);
  assert.equal(resolve.env.STANDARDS_DIR, `\${{ steps.standards.outputs.path }}`);
});

test("an owner release is read even when no incremental review is configured", () => {
  const { steps } = readWorkflow("../../workflows/_resolve-pr-context.yml").jobs[
    "resolve-pr-context"
  ];
  assert.doesNotMatch(steps.find(({ id }) => id === "incremental").if, /incremental-config/u);
});
