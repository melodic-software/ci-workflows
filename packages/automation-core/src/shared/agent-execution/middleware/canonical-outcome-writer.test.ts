import assert from "node:assert/strict";
import test from "node:test";

import { createExecutionPipeline } from "../index.ts";
import {
  EXPLORATION_REQUEST,
  makeInvocation,
  successExecutor,
  withTempRoot,
} from "../pipeline.fixture.ts";

test("a structured problem with an unknown or missing category is kept as other", async () => {
  await withTempRoot("outcome-category-", async (tempRoot, outputDir) => {
    const pipeline = createExecutionPipeline({
      processExecutor: successExecutor({
        structured_output: {
          harness_problems: [
            { category: "made-up", tool: "Read", summary: "unknown category" },
            { summary: "no category" },
            { category: "tool-error", summary: "known category" },
            { category: "tool-error", summary: "  " },
            { category: "tool-error" },
          ],
        },
      }),
    });
    const { runResult } = await pipeline.run({
      ...EXPLORATION_REQUEST,
      runId: "run-category",
      invocation: makeInvocation(tempRoot, { stage: "exploration" }),
      promptText: "Explore.",
      outputDir,
    });
    const kept = (runResult.harnessProblems ?? []).map((entry) =>
      typeof entry === "string" ? entry : [entry.category, entry.tool, entry.summary],
    );
    assert.deepEqual(kept, [
      ["other", "Read", "unknown category"],
      ["other", undefined, "no category"],
      ["tool-error", undefined, "known category"],
    ]);
  });
});
