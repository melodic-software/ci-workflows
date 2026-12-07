import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { buildDashboardViewModel } from "./index.mjs";

test("dashboard accuracy: 0ms spans do not collapse stage p90DurationMs, green PRs emit zero CI-hold bottlenecks, and mainRedDurationMs drives DoD MQ card", () => {
  const observedAt = "2026-12-06T12:00:00Z";
  const mixedTraces = queryTraces(
    [
      ...Array.from({ length: 10 }, (_, idx) => ({
        kind: "lane-outcome",
        traceId: String(idx + 1).padStart(32, "a"),
        spanId: String(idx + 1).padStart(16, "b"),
        lane: "factory-pr-pipeline",
        stage: "pr-pipeline",
        outcome: idx % 2 === 0 ? "skip" : "success",
        durationMs: 0,
        recordedAt: observedAt,
      })),
      {
        kind: "lane-outcome",
        traceId: "c".repeat(32),
        spanId: "d".repeat(16),
        lane: "factory-pr-pipeline",
        stage: "pr-pipeline",
        outcome: "success",
        durationMs: 45_000,
        recordedAt: observedAt,
      },
      {
        kind: "lane-outcome",
        traceId: "e".repeat(32),
        spanId: "f".repeat(16),
        lane: "factory-sweep",
        stage: "sweep",
        outcome: "skip",
        durationMs: 0,
        recordedAt: observedAt,
      },
    ],
    { observedAt },
  );

  const greenBottlenecks = analyzeBottlenecks({
    observedAt,
    events: [
      { kind: "pr-ci-hold", held: false, holdCount: 0, recheckCount: 0 },
      { kind: "pr-ci-hold", held: false, holdCount: 0, recheckCount: 0 },
      { kind: "merge-queue", evicted: false, residencyMs: 60_000 },
      { kind: "pr-merge", autonomous: true, reverted: false },
      { kind: "pr-merge", autonomous: false, reverted: false },
    ],
  });
  assert.equal(
    greenBottlenecks.bottlenecks.some((b) => b.id === "kpi-ci-hold-churn"),
    false,
  );

  const passZeroRedVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      traces: mixedTraces,
      mainRedDurationMs: 0,
    },
    { generatedAt: observedAt },
  );
  const prStage = passZeroRedVm.stages.find((s) => s.id === "pr-pipeline");
  const sweepStage = passZeroRedVm.stages.find((s) => s.id === "sweep");
  assert.equal(prStage?.p90DurationMs, 45_000);
  assert.equal(sweepStage?.p90DurationMs, null);

  const zeroRedCard = passZeroRedVm.dodScorecard.items.find(
    (item) => item.id === "merge-queue-health",
  );
  assert.equal(zeroRedCard?.status, "pass");

  const autoCard = passZeroRedVm.dodScorecard.items.find(
    (item) => item.id === "autonomous-merge-share",
  );
  assert.match(autoCard?.detail ?? "", /human-authored\/manual included/u);

  const underThresholdVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: 600_000,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    underThresholdVm.dodScorecard.items.find(
      (item) => item.id === "merge-queue-health",
    )?.status,
    "pass",
  );

  const atThresholdVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: 900_000,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    atThresholdVm.dodScorecard.items.find(
      (item) => item.id === "merge-queue-health",
    )?.status,
    "fail",
  );

  const pendingVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: null,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    pendingVm.dodScorecard.items.find(
      (item) => item.id === "merge-queue-health",
    )?.status,
    "pending",
  );
});
