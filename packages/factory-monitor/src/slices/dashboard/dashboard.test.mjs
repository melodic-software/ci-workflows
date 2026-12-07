import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildFactorySpanAttributes,
  buildOtlpSpanRecord,
  computeKpiRollup,
  DEFAULT_FACTORY_CONFIG,
  deriveTraceContext,
} from "@melodic-software/factory-core";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import {
  buildDashboardViewModel,
  escapeHtml,
  FACTORY_LIFECYCLE_STAGES,
  renderFactoryDashboardHtml,
  resolveLifecycleStageId,
  summarizeLifecycleStages,
} from "./index.mjs";

const SHA = "f".repeat(40);
const RETIRED_LEGACY_LANE_NAMES = [
  "lane-factory-trends",
  "claude-triage",
  "claude-work",
  "claude-review",
  "claude-rework",
  "claude-fix",
  "claude-sweep",
  "pr-review-gate",
];

function buildSampleTraces() {
  const specs = [
    { stage: "intake", lane: "factory-intake", durSec: 2, status: "ok" },
    { stage: "dossier", lane: "factory-dossier", durSec: 4, status: "ok" },
    { stage: "work", lane: "factory-work", durSec: 12, status: "ok" },
    {
      stage: "code-review",
      lane: "factory-pr-pipeline",
      durSec: 6,
      status: "ok",
    },
    {
      stage: "unblock",
      lane: "factory-pr-pipeline-unblock",
      durSec: 5,
      status: "ok",
    },
    {
      stage: "merge",
      lane: "factory-pr-pipeline-merge",
      durSec: 3,
      status: "ok",
    },
    { stage: "sweep", lane: "factory-sweep", durSec: 7, status: "ok" },
  ];

  const records = specs.map((item, idx) => {
    const ctx = deriveTraceContext({
      entityKind: "pr",
      entityId: 42,
      stage: item.stage,
      runId: 500 + idx,
      runAttempt: 1,
    });
    const startNs = BigInt(1_700_000_000 + idx * 10) * 1_000_000_000n;
    const endNs = startNs + BigInt(item.durSec) * 1_000_000_000n;
    return buildOtlpSpanRecord({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      name: `factory.${item.stage}`,
      startTimeUnixNano: String(startNs),
      endTimeUnixNano: String(endNs),
      status: /** @type {"ok"} */ ("ok"),
      attributes: buildFactorySpanAttributes({
        pipelineName: item.lane,
        taskName: item.stage,
        runId: 500 + idx,
        taskResult: "success",
        stage: item.stage,
        entityKind: "pr",
        entityId: 42,
      }),
    });
  });

  return queryTraces(records, { observedAt: "2026-12-05T15:00:00Z" });
}

test("FACTORY_LIFECYCLE_STAGES derives all 7 active stages in canonical order from factory-core lanes", () => {
  assert.deepEqual(
    FACTORY_LIFECYCLE_STAGES.map((s) => s.id),
    ["intake", "dossier", "work", "pr-pipeline", "unblock", "merge", "sweep"],
  );
  for (const stage of FACTORY_LIFECYCLE_STAGES) {
    assert.ok(
      stage.workflowLane in DEFAULT_FACTORY_CONFIG.lanes,
      `missing factory-core lane ${stage.workflowLane}`,
    );
  }
  assert.equal(
    resolveLifecycleStageId("security-review", "factory-pr-pipeline"),
    "pr-pipeline",
  );
  assert.equal(resolveLifecycleStageId("implement", "work"), "work");
  assert.equal(resolveLifecycleStageId("unknown-stage", "unknown-lane"), null);
});

test("renderFactoryDashboardHtml renders all 7 active stages, 10 KPI cards, inline SVG charts, zero CDNs/scripts/em-dashes", () => {
  const status = computeFleetStatus(
    [
      {
        owner: "acme",
        repo: "alpha",
        observedAt: "2026-12-05T15:00:00Z",
        openReadyIssues: 6,
        activeWipSlots: 2,
        maxConcurrent: 4,
        prs: [
          {
            number: 42,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: false,
            ownerGatePending: false,
          },
        ],
      },
    ],
    { observedAt: "2026-12-05T15:00:00Z" },
  );

  const telemetryEvents = [
    { kind: "e2e-lead-time", leadTimeMs: 900_000 },
    { kind: "e2e-lead-time", leadTimeMs: 1_800_000 },
    { kind: "pr-merge", autonomous: true, reverted: false },
    { kind: "pr-merge", autonomous: true, reverted: false },
    { kind: "concurrency-sample", activeSlots: 2, maxConcurrent: 4 },
    { kind: "pr-ci-hold", holdCount: 1, recheckCount: 1 },
    { kind: "merge-queue", evicted: false, residencyMs: 120_000 },
    {
      kind: "lane-outcome",
      lane: "work",
      runId: 101,
      outcome: "success",
      durationMs: 45_000,
      costUsd: 0.12,
      usage: { input: 24_000, output: 6_000, cacheRead: 12_000 },
    },
  ];
  const bottlenecks = analyzeBottlenecks({
    events: telemetryEvents,
    repoSnapshots: [],
    observedAt: "2026-12-05T15:00:00Z",
  });
  const priorRollup = computeKpiRollup(
    [
      { kind: "e2e-lead-time", leadTimeMs: 2_400_000 },
      { kind: "pr-merge", autonomous: false, reverted: false },
      { kind: "concurrency-sample", activeSlots: 3, maxConcurrent: 4 },
    ],
    { generatedAt: "2026-12-04T15:00:00Z" },
  );
  const traces = buildSampleTraces();

  const html = renderFactoryDashboardHtml(
    {
      status,
      bottlenecks,
      traces,
      budget: {
        requestsSent: 24,
        notModifiedHits: 18,
        remaining: 4200,
        limit: 5000,
        resetAtIso: "2026-12-05T16:00:00Z",
        peakUtilizationRatio: 0.16,
      },
      history: [priorRollup, bottlenecks.kpiRollup],
    },
    { theme: "light", title: "Factory Trends" },
  );

  assert.match(html, /^<!doctype html>/u);
  assert.match(html, /<html lang="en" data-theme="light">/u);
  assert.match(html, /prefers-color-scheme: light/u);

  assert.doesNotMatch(html, /<script\b/iu);
  assert.doesNotMatch(html, /https?:\/\//iu);
  assert.doesNotMatch(html, /\u2014/u);

  for (const retired of RETIRED_LEGACY_LANE_NAMES) {
    assert.equal(
      html.includes(retired),
      false,
      `dashboard must not mention retired legacy name "${retired}"`,
    );
  }

  const stagePositions = FACTORY_LIFECYCLE_STAGES.map((s) =>
    html.indexOf(`data-stage="${s.id}"`),
  );
  for (let i = 0; i < stagePositions.length; i++) {
    assert.ok(
      (stagePositions[i] ?? -1) >= 0,
      `missing stage card for ${FACTORY_LIFECYCLE_STAGES[i]?.id}`,
    );
    if (i > 0) {
      assert.ok(
        (stagePositions[i] ?? -1) > (stagePositions[i - 1] ?? -1),
        `stage ${FACTORY_LIFECYCLE_STAGES[i]?.id} rendered out of lifecycle order`,
      );
    }
  }
  for (const stage of FACTORY_LIFECYCLE_STAGES) {
    assert.ok(
      html.includes(stage.workflowLane),
      `missing workflow lane badge ${stage.workflowLane}`,
    );
  }

  for (const kpiId of [
    "e2e-lead-time",
    "autonomous-merge",
    "wip-conwip",
    "ci-hold-churn",
    "merge-queue",
    "token-usage",
    "perf-budget",
    "open-prs-blockers",
    "rate-limit-headroom",
    "skip-repeat",
  ]) {
    assert.ok(
      html.includes(`data-kpi="${kpiId}"`),
      `missing KPI card ${kpiId}`,
    );
  }
  assert.match(html, /<svg class="stage-chart"/u);
  assert.match(html, /<svg class="sparkline"/u);
  assert.match(html, /<svg class="meter-bar"/u);
  assert.match(html, /4200\/5000/u);
  assert.match(html, /100\.0%/u);
});

test("renderFactoryDashboardHtml neutralizes XSS payloads across every dynamic field", () => {
  const payload = "<script>alert(\"xss\")</script><img src=x onerror='boom()'>";
  assert.equal(
    escapeHtml(payload),
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;img src=x onerror=&#39;boom()&#39;&gt;",
  );

  const status = computeFleetStatus(
    [
      {
        owner: "org",
        repo: payload,
        observedAt: "2026-12-05T15:00:00Z",
        prs: [
          {
            number: 9,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "CONFLICTING",
            reviewDecision: "CHANGES_REQUESTED",
            checks: [{ name: "CI Status", kind: "check", state: "FAILURE" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
        ],
      },
    ],
    { observedAt: "2026-12-05T15:00:00Z" },
  );
  const bottlenecks = analyzeBottlenecks({
    repoSnapshots: [
      {
        owner: "org",
        repo: payload,
        observedAt: "2026-12-05T15:00:00Z",
        prs: [
          {
            number: 9,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "CONFLICTING",
            reviewDecision: "CHANGES_REQUESTED",
            checks: [{ name: "CI Status", kind: "check", state: "FAILURE" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
        ],
      },
    ],
    observedAt: "2026-12-05T15:00:00Z",
  });

  const html = renderFactoryDashboardHtml(
    {
      status,
      bottlenecks,
      worktrees: {
        schemaVersion: 1,
        observedAt: "2026-12-05T15:00:00Z",
        readOnly: true,
        totalWorktrees: 1,
        dirtyCount: 1,
        staleCount: 0,
        lockedCount: 0,
        entries: [
          {
            path: `/tmp/${payload}`,
            branch: `feat/${payload}`,
            headSha: SHA,
            dirty: true,
            detached: false,
            locked: false,
            stale: false,
            reasons: [payload],
          },
        ],
      },
    },
    { title: payload, subtitle: payload },
  );

  assert.doesNotMatch(html, /<script>/u);
  assert.doesNotMatch(html, /<img src=x/u);
  assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/u);
});

test("renderFactoryDashboardHtml handles empty inputs and standalone KpiRollup cleanly", () => {
  const emptyHtml = renderFactoryDashboardHtml(null, {
    generatedAt: "2026-12-05T15:00:00Z",
  });
  assert.match(emptyHtml, /Idle \/ Empty/u);
  assert.match(emptyHtml, /No repositories/u);
  assert.match(emptyHtml, /No active bottlenecks/u);
  assert.match(emptyHtml, /No trace spans/u);
  assert.match(emptyHtml, /No worktrees audited/u);
  assert.match(emptyHtml, /offline \/ n\/a/u);
  for (const stage of FACTORY_LIFECYCLE_STAGES) {
    assert.ok(emptyHtml.includes(`data-stage="${stage.id}"`));
  }

  const rollup = computeKpiRollup(
    [{ kind: "e2e-lead-time", leadTimeMs: 300_000 }],
    { generatedAt: "2026-12-05T15:00:00Z" },
  );
  const fromRollup = renderFactoryDashboardHtml(rollup);
  assert.match(fromRollup, /5\.0m \/ 5\.0m/u);

  const fromWrapped = renderFactoryDashboardHtml({
    kind: "kpi-rollup",
    rollup,
  });
  assert.match(fromWrapped, /5\.0m \/ 5\.0m/u);
});

test("summarizeLifecycleStages classifies timeout, cancellation, cancelled, error, and unknown statuses without inflating successCount", () => {
  const traces = queryTraces(
    [
      {
        kind: "lane-outcome",
        traceId: "1".repeat(32),
        spanId: "1".repeat(16),
        lane: "factory-work",
        stage: "work",
        outcome: "timeout",
        durationMs: 300_000,
        recordedAt: "2026-12-05T15:00:00Z",
      },
      {
        kind: "lane-outcome",
        traceId: "2".repeat(32),
        spanId: "2".repeat(16),
        lane: "factory-dossier",
        stage: "dossier",
        outcome: "cancellation",
        durationMs: 4_000,
        recordedAt: "2026-12-05T15:00:00Z",
      },
      {
        kind: "lane-outcome",
        traceId: "3".repeat(32),
        spanId: "3".repeat(16),
        lane: "factory-dossier",
        stage: "dossier",
        outcome: "cancelled",
        durationMs: 5_000,
        recordedAt: "2026-12-05T15:00:01Z",
      },
      {
        kind: "lane-outcome",
        traceId: "4".repeat(32),
        spanId: "4".repeat(16),
        lane: "factory-sweep",
        stage: "sweep",
        outcome: "unknown",
        durationMs: 2_000,
        recordedAt: "2026-12-05T15:00:02Z",
      },
    ],
    { observedAt: "2026-12-05T15:00:00Z" },
  );
  const status = computeFleetStatus([], { observedAt: "2026-12-05T15:00:00Z" });
  const kpiRollup = computeKpiRollup([], {
    generatedAt: "2026-12-05T15:00:00Z",
  });

  const stages = summarizeLifecycleStages(traces, status, kpiRollup);
  const work = stages.find((s) => s.id === "work");
  const dossier = stages.find((s) => s.id === "dossier");
  const sweep = stages.find((s) => s.id === "sweep");

  assert.equal(work?.successCount, 0);
  assert.equal(work?.failureCount, 1);
  assert.equal(work?.tone, "danger");

  assert.equal(dossier?.successCount, 0);
  assert.equal(dossier?.failureCount, 0);
  assert.equal(dossier?.cancelledCount, 2);
  assert.equal(dossier?.tone, "warn");

  assert.equal(sweep?.successCount, 0);
  assert.equal(sweep?.failureCount, 0);
  assert.equal(sweep?.tone, "warn");

  const timeoutHtml = renderFactoryDashboardHtml({ status, traces });
  assert.match(timeoutHtml, /Action Needed/u);
  assert.match(timeoutHtml, /0 ok \/ 1 fail \/ 0 skip/u);
  assert.match(timeoutHtml, /0 ok \/ 0 fail \/ 2 cancel \/ 0 skip/u);

  const cancelOnlyTraces = queryTraces(
    [
      {
        kind: "lane-outcome",
        traceId: "5".repeat(32),
        spanId: "5".repeat(16),
        lane: "factory-dossier",
        stage: "dossier",
        outcome: "cancelled",
        durationMs: 1_500,
        recordedAt: "2026-12-05T15:00:00Z",
      },
    ],
    { observedAt: "2026-12-05T15:00:00Z" },
  );
  const cancelHtml = renderFactoryDashboardHtml({
    status,
    traces: cancelOnlyTraces,
  });
  assert.match(cancelHtml, /Degraded/u);
  assert.doesNotMatch(cancelHtml, />Healthy</u);
});

test("dashboard audit: all 10 KPI cards, validation checks, PR-age alerts, and decoupled repo conventions render cleanly with zero NaN/undefined", () => {
  const observedAt = "2026-12-05T15:00:00Z";
  const snapshots = [
    {
      owner: "acme",
      repo: "alpha",
      observedAt,
      openReadyIssues: 5,
      activeWipSlots: 2,
      maxConcurrent: 6,
      prTimestamps: [
        { number: 42, createdAt: "2026-12-01T15:00:00Z" },
        { number: 43, createdAt: "2026-12-05T12:00:00Z" },
      ],
      prs: [
        {
          number: 42,
          headSha: SHA,
          baseRef: "main",
          state: /** @type {"OPEN"} */ ("OPEN"),
          isDraft: false,
          mergeable: /** @type {"MERGEABLE"} */ ("MERGEABLE"),
          reviewDecision: /** @type {"APPROVED"} */ ("APPROVED"),
          checks: [
            {
              name: "CI Status",
              kind: /** @type {"check"} */ ("check"),
              state: /** @type {"SUCCESS"} */ ("SUCCESS"),
            },
          ],
          unresolvedThreads: [],
          hadPreviousPassingCi: false,
          ownerGatePending: false,
        },
        {
          number: 43,
          headSha: SHA,
          baseRef: "main",
          state: /** @type {"OPEN"} */ ("OPEN"),
          isDraft: false,
          mergeable: /** @type {"UNKNOWN"} */ ("UNKNOWN"),
          reviewDecision: null,
          checks: [
            {
              name: "CI Status",
              kind: /** @type {"check"} */ ("check"),
              state: /** @type {"PENDING"} */ ("PENDING"),
            },
          ],
          unresolvedThreads: [],
          hadPreviousPassingCi: false,
          ownerGatePending: false,
        },
      ],
    },
  ];

  const status = computeFleetStatus(snapshots, { observedAt });
  const bottlenecks = analyzeBottlenecks({
    repoSnapshots: snapshots,
    observedAt,
  });
  const traces = queryTraces([], { observedAt });
  const xssPayload = '<script>alert("conv")</script>';

  const vm = buildDashboardViewModel(
    {
      status,
      bottlenecks,
      traces,
      budget: {
        requestsSent: 15,
        notModifiedHits: 10,
        remaining: 4500,
        limit: 5000,
        resetAtIso: "2026-12-05T16:00:00Z",
        peakUtilizationRatio: 0.1,
      },
      repoConventions: [
        {
          repository: "acme/alpha",
          hasFactoryConfig: true,
          configValid: true,
          configError: null,
          enabledStages: ["intake", "work", "code-review", "security-review"],
          disabledStages: ["merge"],
          conwipEnabled: true,
          conwipLowWater: 2,
          conwipHighWater: 6,
          defaultAdapter: "claude",
          configuredReviewers: ["code-review:claude", "security-review:codex"],
          executionMode: "parallel",
          runnerDefault: "ubuntu-24.04",
        },
        {
          repository: `acme/${xssPayload}`,
          hasFactoryConfig: true,
          configValid: false,
          configError: xssPayload,
          enabledStages: ["work"],
          disabledStages: [],
          conwipEnabled: false,
          conwipLowWater: 1,
          conwipHighWater: 3,
          defaultAdapter: "gemini",
          configuredReviewers: [xssPayload],
          executionMode: "sync",
          runnerDefault: "ubuntu-24.04",
        },
      ],
      collector: {
        discoveryMode: "org",
        org: "acme",
        pollIntervalMs: 60_000,
        tokenSource: "token-cmd",
        cycleCount: 3,
        errors: [],
      },
    },
    { refreshIntervalSec: 60, apiStateUrl: "/api/state" },
  );

  assert.equal(vm.kpiCards.length, 10);
  const byId = new Map(vm.kpiCards.map((c) => [c.id, c]));
  assert.equal(byId.get("e2e-lead-time")?.primaryValue, "No data yet");
  assert.equal(byId.get("autonomous-merge")?.primaryValue, "No data yet");
  assert.equal(byId.get("wip-conwip")?.primaryValue, "33.3%");
  assert.equal(byId.get("ci-hold-churn")?.primaryValue, "No data yet");
  assert.equal(byId.get("ci-hold-churn")?.tone, "neutral");
  assert.equal(byId.get("merge-queue")?.primaryValue, "No data yet");
  assert.equal(byId.get("token-usage")?.primaryValue, "No data yet");
  assert.equal(byId.get("perf-budget")?.primaryValue, "No data yet");
  assert.match(
    byId.get("open-prs-blockers")?.primaryValue ?? "",
    /2 PRs \/ 1 findings/u,
  );
  assert.match(byId.get("open-prs-blockers")?.detail ?? "", /oldest 4\.0d/u);
  assert.equal(
    byId.get("rate-limit-headroom")?.primaryValue,
    "90.0% (4500/5000)",
  );
  assert.equal(byId.get("skip-repeat")?.primaryValue, "No data yet");

  const checksById = new Map(vm.validationChecks.map((c) => [c.id, c]));
  assert.equal(checksById.get("auth-token")?.status, "pass");
  assert.equal(checksById.get("auth-token")?.value, "token-cmd");
  assert.equal(checksById.get("config-conventions")?.status, "warn");
  assert.equal(checksById.get("pr-age")?.status, "fail");
  assert.equal(checksById.get("pr-age")?.value, "oldest 4.0d");

  const html = renderFactoryDashboardHtml(vm.snapshot, {
    refreshIntervalSec: 60,
    apiStateUrl: "/api/state",
  });
  assert.doesNotMatch(html, /\bNaN\b/u);
  assert.doesNotMatch(html, /\bundefined\b/u);
  assert.doesNotMatch(html, /<script\b/iu);
  assert.doesNotMatch(html, /\u2014/u);
  assert.match(html, /data-section="repo-conventions"/u);
  assert.match(html, /security-review:codex/u);
  assert.match(html, /on: 2 \/ 6/u);
  assert.match(html, /PR #42 has been open for 4\.0d/u);
  assert.match(html, /data-validation-check="pr-age"/u);
  assert.match(html, /<meta http-equiv="refresh" content="60">/u);
  assert.match(html, /href="\/api\/state"/u);

  const failedTokenVm = buildDashboardViewModel({
    status,
    bottlenecks,
    traces,
    collector: {
      discoveryMode: "configured",
      tokenSource: "token-cmd-failed",
      cycleCount: 1,
      errors: [],
    },
  });
  const failedAuthCheck = failedTokenVm.validationChecks.find(
    (c) => c.id === "auth-token",
  );
  assert.equal(failedAuthCheck?.status, "fail");
  assert.equal(failedAuthCheck?.value, "token-cmd-failed");
  assert.equal(failedTokenVm.overallTone, "danger");
});

test("html-renderer displays section badges, caps traces at 60 newest spans, caps worktrees at 50 actionable-first entries, and states KPI units/stats", () => {
  const manySpanRecords = Array.from({ length: 65 }, (_, idx) => {
    const num = idx + 1;
    const ctx = deriveTraceContext({
      entityKind: "pr",
      entityId: num,
      stage: "work",
      runId: 2000 + num,
      runAttempt: 1,
    });
    const startSec = 1_700_000_000 + num * 60;
    return buildOtlpSpanRecord({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      name: `factory.work.span-${String(num).padStart(2, "0")}`,
      startTimeUnixNano: String(BigInt(startSec) * 1_000_000_000n),
      endTimeUnixNano: String(BigInt(startSec + 10) * 1_000_000_000n),
      status: "ok",
      attributes: buildFactorySpanAttributes({
        pipelineName: "factory-work",
        taskName: "factory-work",
        runId: 2000 + num,
        taskResult: "success",
        stage: "work",
        entityKind: "pr",
        entityId: num,
      }),
    });
  });
  const traces = queryTraces(manySpanRecords, {
    observedAt: "2026-12-05T15:00:00Z",
  });

  const manyWorktrees = {
    schemaVersion: /** @type {const} */ (1),
    observedAt: "2026-12-05T15:00:00Z",
    readOnly: /** @type {const} */ (true),
    totalWorktrees: 55,
    dirtyCount: 1,
    staleCount: 1,
    lockedCount: 1,
    entries: Array.from({ length: 55 }, (_, idx) => ({
      path: `/tmp/wt-${String(idx + 1).padStart(2, "0")}`,
      branch: `feat/wt-${idx + 1}`,
      headSha: SHA,
      dirty: idx === 54,
      detached: false,
      locked: idx === 53,
      stale: idx === 52,
      reasons:
        idx === 54
          ? ["uncommitted changes"]
          : idx === 53
            ? ["locked"]
            : idx === 52
              ? ["stale (>=7d or missing)"]
              : [],
    })),
  };

  const vm = buildDashboardViewModel(
    { traces, worktrees: manyWorktrees },
    { generatedAt: "2026-12-05T15:00:00Z", apiStateUrl: "/api/state" },
  );
  const telemetryCheck = vm.validationChecks.find(
    (c) => c.id === "telemetry-freshness",
  );
  assert.equal(telemetryCheck?.status, "pass");
  assert.equal(telemetryCheck?.value, "65 traces / 65 spans");

  const cardById = new Map(vm.kpiCards.map((c) => [c.id, c]));
  assert.match(cardById.get("e2e-lead-time")?.detail ?? "", /ms\/s\/m\/h/u);
  assert.match(cardById.get("autonomous-merge")?.detail ?? "", /%/u);
  assert.match(cardById.get("wip-conwip")?.detail ?? "", /slots/u);
  assert.match(cardById.get("ci-hold-churn")?.detail ?? "", /holds\/PR/u);
  assert.match(cardById.get("token-usage")?.detail ?? "", /tokens \/ USD/u);
  assert.match(cardById.get("perf-budget")?.detail ?? "", /p95/u);
  assert.match(cardById.get("rate-limit-headroom")?.detail ?? "", /req/u);

  const html = renderFactoryDashboardHtml(vm.snapshot, {
    generatedAt: "2026-12-05T15:00:00Z",
    apiStateUrl: "/api/state",
  });
  assert.match(html, /65 traces \/ 65 spans/u);
  assert.match(html, /Showing newest 60 of 65 spans/u);
  assert.match(html, /factory\.work\.span-65/u);
  assert.doesNotMatch(html, /factory\.work\.span-01/u);
  assert.match(html, /Total: 55/u);
  assert.match(html, /Dirty: 1/u);
  assert.match(html, /Stale: 1/u);
  assert.match(html, /Locked: 1/u);
  assert.match(html, /Showing top 50 of 55 worktrees/u);
  assert.match(html, /\/tmp\/wt-55/u);
  assert.match(html, /\/tmp\/wt-54/u);
  assert.doesNotMatch(html, /<script\b/iu);
  assert.doesNotMatch(html, /https?:\/\//iu);
  assert.doesNotMatch(html, /\u2014/u);
});

test("buildDashboardViewModel computes 6-KPI Program DoD Scorecard across pending, pass, and fail states", () => {
  const observedAt = "2026-12-06T12:00:00Z";
  const expectedIds = [
    "e2e-lead-time",
    "pr-ci-reliability",
    "merge-queue-health",
    "github-token-peak",
    "autonomous-merge-share",
    "issue-burndown",
  ];

  const emptyVm = buildDashboardViewModel(null, { generatedAt: observedAt });
  assert.equal(emptyVm.dodScorecard.totalCount, 6);
  assert.equal(emptyVm.dodScorecard.pendingCount, 6);
  assert.equal(emptyVm.dodScorecard.passedCount, 0);
  assert.equal(emptyVm.dodScorecard.failedCount, 0);
  assert.equal(emptyVm.dodScorecard.overallStatus, "pending");
  assert.deepEqual(
    emptyVm.dodScorecard.items.map((item) => item.id),
    expectedIds,
  );

  const passStatus = computeFleetStatus(
    [
      {
        owner: "acme",
        repo: "alpha",
        observedAt,
        openReadyIssues: 0,
        activeWipSlots: 0,
        maxConcurrent: 4,
        prs: [],
      },
    ],
    { observedAt },
  );
  const passBottlenecks = analyzeBottlenecks({
    observedAt,
    events: [
      { kind: "e2e-lead-time", leadTimeMs: 1_200_000 },
      { kind: "e2e-lead-time", leadTimeMs: 3_600_000 },
      { kind: "pr-ci-hold", held: false, holdCount: 0, recheckCount: 0 },
      { kind: "merge-queue", evicted: false, residencyMs: 60_000 },
      { kind: "pr-merge", autonomous: true, reverted: false },
    ],
  });
  const passVm = buildDashboardViewModel(
    {
      status: passStatus,
      bottlenecks: passBottlenecks,
      traces: buildSampleTraces(),
      mainRedDurationMs: 120_000,
      budget: {
        requestsSent: 40,
        notModifiedHits: 30,
        remaining: 3750,
        limit: 5000,
        resetAtIso: "2026-12-06T13:00:00Z",
        peakUtilizationRatio: 0.25,
      },
    },
    { generatedAt: observedAt },
  );
  assert.equal(passVm.dodScorecard.overallStatus, "pass");
  assert.equal(passVm.dodScorecard.passedCount, 6);
  assert.equal(passVm.dodScorecard.failedCount, 0);
  assert.equal(passVm.dodScorecard.pendingCount, 0);

  const failSnapshots = [
    {
      owner: "acme",
      repo: "alpha",
      observedAt,
      openReadyIssues: 5,
      activeWipSlots: 0,
      maxConcurrent: 4,
      prs: [
        {
          number: 77,
          headSha: SHA,
          baseRef: "main",
          state: /** @type {"OPEN"} */ ("OPEN"),
          isDraft: false,
          mergeable: /** @type {"MERGEABLE"} */ ("MERGEABLE"),
          reviewDecision: /** @type {"APPROVED"} */ ("APPROVED"),
          checks: [
            {
              name: "CI Status",
              kind: /** @type {"check"} */ ("check"),
              state: /** @type {"FAILURE"} */ ("FAILURE"),
            },
          ],
          unresolvedThreads: [],
          hadPreviousPassingCi: true,
          ownerGatePending: false,
        },
      ],
    },
  ];
  const failBottlenecks = analyzeBottlenecks({
    observedAt,
    repoSnapshots: failSnapshots,
    events: [
      { kind: "e2e-lead-time", leadTimeMs: 3_000_000 },
      { kind: "e2e-lead-time", leadTimeMs: 14_400_000 },
      { kind: "pr-ci-hold", held: true, holdCount: 1, recheckCount: 2 },
      { kind: "merge-queue", evicted: true, residencyMs: 180_000 },
      { kind: "pr-merge", autonomous: false, reverted: true },
    ],
  });
  const failVm = buildDashboardViewModel(
    {
      status: computeFleetStatus(failSnapshots, { observedAt }),
      bottlenecks: failBottlenecks,
      budget: {
        requestsSent: 3200,
        notModifiedHits: 100,
        remaining: 1800,
        limit: 5000,
        resetAtIso: "2026-12-06T13:00:00Z",
        peakUtilizationRatio: 0.64,
      },
    },
    { generatedAt: observedAt },
  );
  assert.equal(failVm.dodScorecard.overallStatus, "fail");
  assert.equal(failVm.dodScorecard.failedCount, 6);
  assert.equal(failVm.dodScorecard.passedCount, 0);

  const partialVm = buildDashboardViewModel(
    {
      bottlenecks: analyzeBottlenecks({
        observedAt,
        events: [
          { kind: "pr-ci-hold", held: true, holdCount: 1, recheckCount: 0 },
          { kind: "merge-queue", evicted: false, residencyMs: 60_000 },
          { kind: "pr-merge", autonomous: true, reverted: false },
        ],
      }),
    },
    { generatedAt: observedAt },
  );
  const partialById = new Map(
    partialVm.dodScorecard.items.map((item) => [item.id, item]),
  );
  assert.equal(partialById.get("pr-ci-reliability")?.status, "pending");
  assert.equal(partialById.get("merge-queue-health")?.status, "pending");

  const redMainVm = buildDashboardViewModel(
    {
      bottlenecks: analyzeBottlenecks({
        observedAt,
        events: [
          { kind: "merge-queue", evicted: false, residencyMs: 60_000 },
          { kind: "pr-merge", autonomous: true, reverted: false },
        ],
      }),
      mainRedDurationMs: 1_200_000,
    },
    { generatedAt: observedAt },
  );
  const redMainItem = redMainVm.dodScorecard.items.find(
    (item) => item.id === "merge-queue-health",
  );
  assert.equal(redMainItem?.status, "fail");
});

test("renderFactoryDashboardHtml renders Program DoD Scorecard and Micro Perf-Budget Top Offenders with strict XSS escaping", () => {
  const observedAt = "2026-12-06T12:00:00Z";
  const bottlenecks = analyzeBottlenecks({
    observedAt,
    events: [
      {
        kind: "perf-check",
        repository: "acme/api",
        job: "integration-suite",
        durationMs: 485_000,
        url: "https://github.com/acme/api/actions/runs/5001",
      },
      {
        kind: "perf-check",
        repository: "acme/<script>bad</script>",
        job: "xss-check",
        durationMs: 360_000,
        url: "javascript:alert(1)",
      },
    ],
  });

  const html = renderFactoryDashboardHtml(
    { bottlenecks },
    { generatedAt: observedAt },
  );

  assert.match(html, /data-section="dod-scorecard"/u);
  assert.match(html, /data-dod-kpi="e2e-lead-time"/u);
  assert.match(html, /data-dod-kpi="issue-burndown"/u);
  assert.match(html, /data-section="perf-offenders"/u);
  assert.match(html, /integration-suite/u);
  assert.match(html, /https:\/\/github\.com\/acme\/api\/actions\/runs\/5001/u);
  assert.doesNotMatch(html, /javascript:alert/u);
  assert.doesNotMatch(html, /<script>bad<\/script>/u);
  assert.doesNotMatch(html, /\u2014/u);
});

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
