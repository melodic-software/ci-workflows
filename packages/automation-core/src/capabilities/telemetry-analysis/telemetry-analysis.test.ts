import assert from "node:assert/strict";
import test from "node:test";
import {
  computeDoraMetrics,
  computeKpiRollup,
  computeReworkMetrics,
  formatKpiRollupNdjson,
  renderKpiRollupMarkdown,
} from "./index.ts";

test("telemetry analysis computes DORA, rework, cost, and P95 metrics purely", () => {
  const samples = [
    {
      runId: "r1",
      stageId: "work-implementation",
      status: "pass" as const,
      durationMs: 1200,
      costUsd: 0.25,
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
      mergedDeployment: true,
      changeFailed: false,
      leadTimeMs: 4000,
      fixupCommitCount: 0,
    },
    {
      runId: "r2",
      stageId: "pull-request-unblocking",
      status: "fail" as const,
      durationMs: 2500,
      costUsd: 0.4,
      inputTokens: 1500,
      outputTokens: 500,
      cacheReadTokens: 0,
      mergedDeployment: true,
      changeFailed: true,
      leadTimeMs: 8000,
      recoveryTimeMs: 1800,
      unblockAttempt: true,
      fixupCommitCount: 2,
    },
  ];

  const dora = computeDoraMetrics(samples);
  assert.equal(dora.mergedDeployments, 2);
  assert.equal(dora.leadTimeMedianMs, 6000);
  assert.equal(dora.changeFailureRate, 0.5);
  assert.equal(dora.mttrMedianMs, 1800);

  const rework = computeReworkMetrics(samples);
  assert.equal(rework.reworkRate, 0.5);
  assert.equal(rework.unblockAttemptsTotal, 1);
  assert.equal(rework.fixupCommitsTotal, 2);

  const rollup = computeKpiRollup(samples, {
    startIso: "2026-12-13T00:00:00Z",
    endIso: "2026-12-13T23:59:59Z",
  });
  assert.equal(rollup.runsTotal, 2);
  assert.equal(rollup.totalCostUsd, 0.65);
  assert.equal(rollup.p95DurationMs, 2500);

  const ndjson = formatKpiRollupNdjson(rollup);
  assert.ok(ndjson.endsWith("\n"));
  assert.equal(JSON.parse(ndjson).runsTotal, 2);

  const md = renderKpiRollupMarkdown(rollup);
  assert.match(md, /Change Failure Rate \| 50\.0%/);
});
