import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import workflowYaml from "#scripts/workflow-yaml";

test("incremental review continues when the standards download fails", () => {
  const action = readFileSync(new URL("action.yml", import.meta.url), "utf8");
  const { steps } = workflowYaml.parseWorkflow(action).runs;
  const standards = steps.find(({ id }) => id === "standards");
  const resolve = steps.find(({ id }) => id === "resolve");
  assert.ok(standards["continue-on-error"]);
  assert.equal(resolve.env.STANDARDS_DIR, "${{ steps.standards.outputs.path }}");
});
