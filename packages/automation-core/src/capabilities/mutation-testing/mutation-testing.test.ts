import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDiffMutationSummaryReport,
  formatDiffMutationMarkdown,
} from "./index.ts";

test("mutation report scopes strictly to changed diff with zero numeric gate threshold", () => {
  const report = buildDiffMutationSummaryReport({
    totalMutantsEvaluated: 20,
    killedCount: 18,
    survivors: [
      {
        id: "m1",
        path: "packages/automation-core/src/shared/runtime/retry.ts",
        line: 88,
        mutator: "ConditionalExpression",
        replacementPreview: "false",
        inChangedDiff: true,
      },
      {
        id: "m2",
        path: "packages/automation-core/src/old.ts",
        line: 12,
        mutator: "ArithmeticOperator",
        replacementPreview: "-",
        inChangedDiff: false,
      },
    ],
  });

  assert.equal(report.hasGateThreshold, false);
  assert.equal(report.diffScopedSurvivors.length, 1);
  assert.equal(report.suppressedOutsideDiffCount, 1);
  assert.match(formatDiffMutationMarkdown(report), /ConditionalExpression/);
});
