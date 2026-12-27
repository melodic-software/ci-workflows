import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateHarnessProblems,
  buildTelemetrySummaryV1,
  renderTelemetrySummaryReport,
} from "./index.ts";

test("telemetry-summary aggregates harnessProblems and renders table in report", () => {
  const samples = [
    {
      runId: "1",
      stageId: "code-review",
      status: "fail" as const,
      durationMs: 1000,
      costUsd: 0.1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      harnessProblems: ["context file missing for commit abcdef1234"],
      harnessProblemsCount: 1,
    },
    {
      runId: "2",
      stageId: "code-review",
      status: "fail" as const,
      durationMs: 1000,
      costUsd: 0.1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      harnessProblems: ["context file missing for commit 9876543210"],
      harnessProblemsCount: 1,
    },
  ];
  const agg = aggregateHarnessProblems(samples);
  assert.equal(agg?.totalCount, 2);
  assert.equal(agg?.affectedRuns, 2);
  assert.equal(agg?.topProblems.length, 1);
  assert.equal(agg?.topProblems[0]?.count, 2);

  const summary = buildTelemetrySummaryV1({
    samples,
    repository: "melodic-software/ci-workflows",
    generatedAt: "2026-12-27T12:00:00Z",
    windowStartIso: "2026-12-13T12:00:00Z",
    windowEndIso: "2026-12-27T12:00:00Z",
    lookbackDays: 14,
  });
  assert.equal(summary.harnessProblems?.totalCount, 2);
  assert.ok(summary.remediations.some((r) => r.triggerMetric === "harnessProblems"));
  const report = renderTelemetrySummaryReport(summary);
  assert.match(report, /Harness Problems: 2 reported across 2 run\(s\)/u);
});
