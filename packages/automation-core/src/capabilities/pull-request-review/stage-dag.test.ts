import assert from "node:assert/strict";
import test from "node:test";

import { planStageExecution } from "./stage-dag.ts";

test("planStageExecution orders requested, default, then custom stages without duplicates", () => {
  assert.deepEqual(
    planStageExecution({
      stageOrder: ["spec-verify", "unknown", "spec-verify"],
      enabledStages: [
        "custom",
        "security-review",
        "code-review",
        "spec-verify",
      ],
    }),
    {
      executionMode: "parallel",
      orderedStages: [
        "spec-verify",
        "code-review",
        "security-review",
        "custom",
      ],
      waves: [["spec-verify", "code-review", "security-review", "custom"]],
    },
  );
});

test("planStageExecution uses the default order when the requested order is empty", () => {
  assert.deepEqual(
    planStageExecution({
      executionMode: "sync",
      stageOrder: [],
      enabledStages: ["security-review", "code-review"],
    }).waves,
    [["code-review"], ["security-review"]],
  );
});

test("planStageExecution plans no waves when no stage is enabled", () => {
  assert.deepEqual(planStageExecution({ enabledStages: [] }).waves, []);
  assert.deepEqual(
    planStageExecution({ executionMode: "sync", enabledStages: [] }).waves,
    [],
  );
});
