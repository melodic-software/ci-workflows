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
        lane: "pull-request-review",
        stage: "pr-pipeline",
        outcome: idx % 2 === 0 ? "skip" : "success",
        durationMs: 0,
        recordedAt: observedAt,
      })),
      {
        kind: "lane-outcome",
        traceId: "c".repeat(32),
        spanId: "d".repeat(16),
        lane: "pull-request-review",
        stage: "pr-pipeline",
        outcome: "success",
        durationMs: 45_000,
        recordedAt: observedAt,
      },
      {
        kind: "lane-outcome",
        traceId: "e".repeat(32),
        spanId: "f".repeat(16),
        lane: "work-admission",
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
  assert.match(autoCard?.detail ?? "", /lane-eligible auto/u);
  assert.match(autoCard?.detail ?? "", /all-PR 50\.0%/u);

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

test("DoD Autonomous Merge Share gates on lane-eligible PRs (>=98%) while reporting all-PR share in detail", () => {
  const observedAt = "2026-12-09T12:00:00Z";

  const mixedPassEvents = [
    ...Array.from({ length: 49 }, () => ({
      kind: "pr-merge",
      laneEligible: true,
      humanAuthored: false,
      autonomous: true,
      reverted: false,
    })),
    {
      kind: "pr-merge",
      laneEligible: true,
      humanAuthored: false,
      autonomous: false,
      manualIntervention: true,
      reverted: false,
    },
    ...Array.from({ length: 20 }, () => ({
      kind: "pr-merge",
      laneEligible: false,
      humanAuthored: true,
      autonomous: false,
      reverted: false,
    })),
  ];
  const passVm = buildDashboardViewModel(
    {
      bottlenecks: analyzeBottlenecks({ observedAt, events: mixedPassEvents }),
    },
    { generatedAt: observedAt },
  );
  const passCard = passVm.dodScorecard.items.find(
    (item) => item.id === "autonomous-merge-share",
  );
  assert.equal(passCard?.status, "pass");
  assert.equal(passCard?.currentValue, "98.0%");
  assert.match(
    passCard?.detail ?? "",
    /49\/50 lane-eligible auto \(1 manual\)/u,
  );
  assert.match(
    passCard?.detail ?? "",
    /all-PR 70\.0% \(49\/70, 20 human-authored excluded\)/u,
  );

  const failEvents = [
    ...Array.from({ length: 48 }, () => ({
      kind: "pr-merge",
      laneEligible: true,
      humanAuthored: false,
      autonomous: true,
      reverted: false,
    })),
    ...Array.from({ length: 2 }, () => ({
      kind: "pr-merge",
      laneEligible: true,
      humanAuthored: false,
      autonomous: false,
      manualIntervention: true,
      reverted: false,
    })),
  ];
  const failVm = buildDashboardViewModel(
    {
      bottlenecks: analyzeBottlenecks({ observedAt, events: failEvents }),
    },
    { generatedAt: observedAt },
  );
  const failCard = failVm.dodScorecard.items.find(
    (item) => item.id === "autonomous-merge-share",
  );
  assert.equal(failCard?.status, "fail");
  assert.equal(failCard?.currentValue, "96.0%");
  assert.match(
    failCard?.detail ?? "",
    /48\/50 lane-eligible auto \(2 manual\)/u,
  );

  const humanOnlyVm = buildDashboardViewModel(
    {
      bottlenecks: analyzeBottlenecks({
        observedAt,
        events: [
          {
            kind: "pr-merge",
            laneEligible: false,
            humanAuthored: true,
            autonomous: false,
          },
          {
            kind: "pr-merge",
            laneEligible: false,
            humanAuthored: true,
            autonomous: false,
          },
        ],
      }),
    },
    { generatedAt: observedAt },
  );
  const humanOnlyCard = humanOnlyVm.dodScorecard.items.find(
    (item) => item.id === "autonomous-merge-share",
  );
  assert.equal(humanOnlyCard?.status, "pending");
  assert.equal(humanOnlyCard?.currentValue, "Pending (0 lane-eligible)");
  assert.match(
    humanOnlyCard?.detail ?? "",
    /all-PR 0\.0% \(0\/2, 2 human-authored excluded\)/u,
  );
});
