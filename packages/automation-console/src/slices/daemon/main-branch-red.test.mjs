import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "@melodic-software/automation-core";
import { computeKpiRollup } from "../../shared/kpi-rollup.ts";
import { buildConsoleOutcomeEvent } from "../../shared/telemetry-events.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import {
  buildDashboardViewModel,
  summarizeLifecycleStages,
} from "../dashboard/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import {
  buildSnapshotPrCiHoldEvents,
  computeMainRedDurationMs,
  createGitHubEtagClient,
  createMonitorDaemon,
  createTelemetryCollector,
  extractMainBranchCiEvents,
  hasCompleteMainWindowCoverage,
  mapClosedPrsToEvents,
} from "./index.mjs";

const SHA = "a".repeat(40);

/**
 * Build a minimal valid ZIP archive for OTel telemetry artifact tests.
 * @param {readonly { name: string; content: string }[]} entries
 * @returns {Uint8Array}
 */
function buildTestZip(entries) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const rawBuf = Buffer.from(item.content, "utf8");
    const compBuf = deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compBuf);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

test("buildSnapshotPrCiHoldEvents does not flag green PRs with hadPreviousPassingCi as CI holds", () => {
  const events = buildSnapshotPrCiHoldEvents(
    [
      {
        owner: "acme",
        repo: "app",
        observedAt: "2026-12-06T12:00:00Z",
        prs: [
          {
            number: 10,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
          {
            number: 11,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "FAILURE" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
          {
            number: 12,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "FAILURE" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: false,
            ownerGatePending: false,
          },
        ],
      },
    ],
    "2026-12-06T12:00:00Z",
  );

  assert.equal(events.length, 3);
  assert.equal(events[0]?.held, false);
  assert.equal(events[0]?.holdCount, 0);
  assert.equal(events[0]?.recheckCount, 0);
  assert.equal(events[1]?.held, true);
  assert.equal(events[1]?.holdCount, 1);
  assert.equal(events[1]?.recheckCount, 1);
  assert.equal(events[2]?.held, true);
  assert.equal(events[2]?.holdCount, 1);
  assert.equal(events[2]?.recheckCount, 0);

  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-06T12:00:00Z",
  });
  assert.equal(rollup.prCiHoldChurn.totalPrs, 3);
  assert.equal(rollup.prCiHoldChurn.ciHoldEvents, 2);
  assert.equal(rollup.prCiHoldChurn.rechecksAfterHold, 1);
});

test("createTelemetryCollector backfills 0ms pr-pipeline artifact spans from real workflow run durations and created_at fallback", async () => {
  const ctx = deriveTraceContext({
    stage: "pr-pipeline",
    runId: "4001",
    runAttempt: 1,
  });
  const zeroNs = String(
    BigInt(Date.parse("2026-12-06T11:02:00Z")) * 1_000_000n,
  );
  const zeroSpan = buildOtlpSpanRecord({
    traceparent: ctx.traceparent,
    spanName: "automation.pr-pipeline.pr-pipeline",
    startTimeUnixNano: zeroNs,
    endTimeUnixNano: zeroNs,
    statusCode: "OK",
    attributes: {
      ...buildAutomationSpanAttributes({
        capability: "pull-request-review",
        stage: "pr-pipeline",
        harness: "claude-code",
        provider: "anthropic",
        workType: "review",
        capabilityTier: "balanced",
        routingEnforcement: "catalog-enforced",
        stopReason: "completed",
        status: "pass",
        runId: "4001",
        model: "claude-sonnet-4-6",
        turnsUsed: 1,
        durationMs: 0,
        inputTokens: 100,
        outputTokens: 20,
      }),
      "automation.entity.kind": "pr",
      "automation.entity.id": "55",
    },
  });
  const zeroOutcome = buildConsoleOutcomeEvent({
    lane: "pr-pipeline",
    stage: "pr-pipeline",
    outcome: "success",
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    runId: 4001,
    entityKind: "pr",
    entityId: 55,
    durationMs: 0,
    recordedAt: "2026-12-06T11:02:00Z",
  });
  const zipBytes = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: `${JSON.stringify(zeroSpan)}\n${JSON.stringify(zeroOutcome)}\n`,
    },
  ]);

  const client = createGitHubEtagClient({
    token: "ghs_duration_backfill_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("/actions/artifacts?")) {
        return new Response(
          JSON.stringify({
            artifacts: [
              {
                id: 8801,
                name: "automation-telemetry-pr-pipeline-55-1",
                expired: false,
                workflow_run: { id: 4001 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/actions/artifacts/8801/zip")) {
        return new Response(Buffer.from(zipBytes), { status: 200 });
      }
      if (target.includes("/actions/runs?per_page=")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 4001,
                path: ".github/workflows/review-pull-request.yml",
                status: "completed",
                conclusion: "success",
                created_at: "2026-12-06T11:00:00Z",
                run_started_at: "2026-12-06T11:00:30Z",
                updated_at: "2026-12-06T11:02:00Z",
                pull_requests: [{ number: 55 }],
              },
              {
                id: 4002,
                path: ".github/workflows/review-pull-request.yml",
                status: "completed",
                conclusion: "success",
                created_at: "2026-12-06T11:05:00Z",
                run_started_at: "2026-12-06T11:06:00Z",
                updated_at: "2026-12-06T11:06:00Z",
                pull_requests: [{ number: 56 }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/runs?branch=")) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const collector = createTelemetryCollector({ client });
  const events = await collector.collectCycle({
    targets: [{ owner: "acme", repo: "app" }],
    snapshots: [],
    observedAt: "2026-12-06T12:00:00Z",
  });

  const traces = queryTraces(events, { observedAt: "2026-12-06T12:00:00Z" });
  const status = computeFleetStatus([], { observedAt: "2026-12-06T12:00:00Z" });
  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-06T12:00:00Z",
  });
  const stages = summarizeLifecycleStages(traces, status, rollup);
  const prStage = stages.find((s) => s.id === "pr-pipeline");

  assert.ok(prStage);
  assert.equal(prStage.p90DurationMs, 90_000);
  assert.ok(prStage.durationsMs.includes(90_000));
  assert.ok(prStage.durationsMs.includes(60_000));
});

test("mapClosedPrsToEvents classifies version-bump and sync-standards branches as autonomous and ignores dead auto_merge field", () => {
  const events = mapClosedPrsToEvents(
    [
      {
        number: 101,
        title: "chore(deps): bump biome",
        created_at: "2026-12-06T10:00:00Z",
        merged_at: "2026-12-06T10:10:00Z",
        head: { ref: "version-bump/biome" },
        user: { type: "User", login: "automation-user" },
        auto_merge: null,
      },
      {
        number: 102,
        title: "chore: sync org standards",
        created_at: "2026-12-06T10:00:00Z",
        merged_at: "2026-12-06T10:15:00Z",
        head: { ref: "sync-standards/main" },
        user: { type: "User", login: "automation-user" },
        auto_merge: null,
      },
      {
        number: 103,
        title: "chore: standards sync PR",
        created_at: "2026-12-06T10:00:00Z",
        merged_at: "2026-12-06T10:16:00Z",
        head: { ref: "chore/standards-sync" },
        user: { type: "User", login: "automation-user" },
        auto_merge: null,
      },
      {
        number: 104,
        title: "fix: manual interactive change",
        created_at: "2026-12-06T10:00:00Z",
        merged_at: "2026-12-06T10:20:00Z",
        head: { ref: "fix/human-branch" },
        user: { type: "User", login: "owner" },
        auto_merge: { enabled_by: { login: "owner" } },
      },
    ],
    "acme/app",
  );

  const merges = events.filter((e) => e.kind === "pr-merge");
  assert.equal(merges.length, 4);
  assert.equal(merges[0]?.autonomous, true);
  assert.equal(merges[1]?.autonomous, true);
  assert.equal(merges[2]?.autonomous, true);
  assert.equal(merges[3]?.autonomous, false);
});

test("computeMainRedDurationMs preserves pre-window failure state across the 7d boundary and evaluates 0-failure, <15m, >=15m, ongoing, and no-runs", () => {
  const observedAt = "2026-12-07T12:00:00Z";

  assert.equal(computeMainRedDurationMs([], observedAt), null);

  const nonMainOnly = extractMainBranchCiEvents(
    [
      {
        id: 1,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "feat/branch",
        event: "pull_request",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T10:00:00Z",
      },
      {
        id: 2,
        path: ".github/workflows/admit-work-items.yml",
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T10:00:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(nonMainOnly.length, 0);
  assert.equal(computeMainRedDurationMs(nonMainOnly, observedAt), null);

  const greenAfterRecoveredPreWindow = extractMainBranchCiEvents(
    [
      {
        id: 10,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-11-20T10:00:00Z",
      },
      {
        id: 11,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-11-20T10:15:00Z",
      },
      {
        id: 12,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-12-06T10:00:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(
    computeMainRedDurationMs(greenAfterRecoveredPreWindow, observedAt),
    0,
  );

  const boundaryCrossingEvents = extractMainBranchCiEvents(
    [
      {
        id: 15,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-11-30T11:30:00Z",
      },
      {
        id: 16,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-11-30T13:00:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(
    computeMainRedDurationMs(boundaryCrossingEvents, observedAt),
    3_600_000,
  );

  const ongoingPreWindowEvents = extractMainBranchCiEvents(
    [
      {
        id: 18,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-11-29T10:00:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(
    computeMainRedDurationMs(ongoingPreWindowEvents, observedAt),
    7 * 86_400_000,
  );

  const shortRedEvents = extractMainBranchCiEvents(
    [
      {
        id: 20,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T10:00:00Z",
      },
      {
        id: 21,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-12-06T10:10:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(computeMainRedDurationMs(shortRedEvents, observedAt), 600_000);

  const longRedEvents = extractMainBranchCiEvents(
    [
      {
        id: 30,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T10:00:00Z",
      },
      {
        id: 31,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "timed_out",
        updated_at: "2026-12-06T10:08:00Z",
      },
      {
        id: 32,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-12-06T10:20:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(computeMainRedDurationMs(longRedEvents, observedAt), 1_200_000);

  const ongoingInWindowEvents = extractMainBranchCiEvents(
    [
      {
        id: 40,
        path: ".github/workflows/ci.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-07T11:45:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(
    computeMainRedDurationMs(ongoingInWindowEvents, observedAt),
    900_000,
  );
});

test("createMonitorDaemon fetches dedicated branch=main completed runs and fails closed (null) when 7d coverage is incomplete", async () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const incompleteRuns = Array.from({ length: 100 }, (_, idx) => ({
    id: 9000 + idx,
    path: ".github/workflows/pr-require-checks.yml",
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    updated_at: new Date(
      Date.parse(observedAt) - idx * 30 * 60_000,
    ).toISOString(),
  }));
  assert.equal(
    hasCompleteMainWindowCoverage(incompleteRuns, observedAt, 100),
    false,
  );

  const completeRuns = [
    ...incompleteRuns.slice(0, 99),
    {
      id: 9999,
      path: ".github/workflows/pr-require-checks.yml",
      head_branch: "main",
      event: "push",
      status: "completed",
      conclusion: "success",
      updated_at: "2026-11-30T11:00:00Z",
    },
  ];
  assert.equal(
    hasCompleteMainWindowCoverage(completeRuns, observedAt, 100),
    true,
  );

  let mode = "complete-red";
  /** @type {string[]} */
  const mainRunUrls = [];

  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo: "app", defaultBranch: "main" }],
    token: "ghs_main_red_coverage_token",
    nowMs: () => Date.parse(observedAt),
    fetchImpl: async (url) => {
      const target = String(url);
      if (
        target.includes(
          "/actions/workflows/pr-require-checks.yml/runs?branch=main&status=completed&per_page=100",
        )
      ) {
        mainRunUrls.push(target);
        if (mode === "incomplete") {
          return new Response(
            JSON.stringify({ workflow_runs: incompleteRuns }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 8001,
                path: ".github/workflows/pr-require-checks.yml",
                head_branch: "main",
                event: "push",
                status: "completed",
                conclusion: "failure",
                updated_at: "2026-12-06T10:00:00Z",
              },
              {
                id: 8002,
                path: ".github/workflows/pr-require-checks.yml",
                head_branch: "main",
                event: "push",
                status: "completed",
                conclusion: "success",
                updated_at: "2026-12-06T10:10:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/runs?per_page=")) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }
      if (target.includes("/actions/artifacts?")) {
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({ data: { repository: { issues: { nodes: [] } } } }),
          { status: 200 },
        );
      }
      if (target.includes("/contents/automation.json")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const liveState = await daemon.runCycle();
  assert.equal(mainRunUrls.length, 1);
  assert.equal(liveState.mainRedDurationMs, 600_000);

  mode = "incomplete";
  const incompleteState = await daemon.runCycle();
  assert.equal(mainRunUrls.length, 6);
  assert.deepEqual(
    mainRunUrls
      .slice(1)
      .map((u) => Number(new URL(u).searchParams.get("page"))),
    [1, 2, 3, 4, 5],
  );
  assert.equal(incompleteState.mainRedDurationMs, null);
  daemon.stop();
});

/**
 * Build a synthetic page of completed default-branch push CI runs ordered newest-first.
 * @param {{
 *   readonly startId: number;
 *   readonly count: number;
 *   readonly startMs: number;
 *   readonly stepMs: number;
 *   readonly conclusions?: ReadonlyMap<number, string>;
 * }} opts
 * @returns {Record<string, unknown>[]}
 */
function buildMainRunPage(opts) {
  return Array.from({ length: opts.count }, (_, idx) => {
    const id = opts.startId - idx;
    return {
      id,
      path: ".github/workflows/pr-require-checks.yml",
      head_branch: "main",
      event: "push",
      status: "completed",
      conclusion: opts.conclusions?.get(id) ?? "success",
      updated_at: new Date(opts.startMs - idx * opts.stepMs).toISOString(),
    };
  });
}

/**
 * Run a single monitor daemon cycle against a stubbed paginated default-branch runs endpoint.
 * @param {{
 *   readonly observedAt: string;
 *   readonly onMainPage: (page: number) => Response;
 * }} opts
 */
async function runPaginatedMainCycle(opts) {
  /** @type {number[]} */
  const requestedPages = [];
  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo: "busy-repo", defaultBranch: "main" }],
    token: "ghs_main_red_pagination_token",
    nowMs: () => Date.parse(opts.observedAt),
    fetchImpl: async (url) => {
      const target = String(url);
      if (
        target.includes(
          "/actions/workflows/pr-require-checks.yml/runs?branch=main&status=completed&per_page=100",
        )
      ) {
        const page = Number(new URL(target).searchParams.get("page"));
        requestedPages.push(page);
        return opts.onMainPage(page);
      }
      if (target.includes("/actions/runs?per_page=")) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }
      if (target.includes("/actions/artifacts?")) {
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({ data: { repository: { issues: { nodes: [] } } } }),
          { status: 200 },
        );
      }
      if (target.includes("/contents/automation.json")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });
  const state = await daemon.runCycle();
  daemon.stop();
  return { state, requestedPages };
}

test("fetchMainBranchRuns paginates page 1+2 to cover 7d, deduplicates overlapping run IDs, stops early before page 3+, and computes exact red duration", async () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const observedMs = Date.parse(observedAt);
  const hourMs = 3_600_000;

  const greenPage1 = buildMainRunPage({
    startId: 5200,
    count: 100,
    startMs: observedMs,
    stepMs: hourMs,
  });
  const greenPage2 = buildMainRunPage({
    startId: 5101,
    count: 100,
    startMs: observedMs - 99 * hourMs,
    stepMs: hourMs,
  });

  const greenResult = await runPaginatedMainCycle({
    observedAt,
    onMainPage: (page) => {
      if (page === 1) {
        return new Response(JSON.stringify({ workflow_runs: greenPage1 }), {
          status: 200,
        });
      }
      if (page === 2) {
        return new Response(JSON.stringify({ workflow_runs: greenPage2 }), {
          status: 200,
        });
      }
      throw new Error(`unexpected page ${page} requested after early stop`);
    },
  });

  const greenBottlenecks = analyzeBottlenecks({
    observedAt,
    events: [{ kind: "merge-queue", evicted: false, residencyMs: 60_000 }],
  });

  assert.deepEqual(greenResult.requestedPages, [1, 2]);
  assert.equal(greenResult.state.mainRedDurationMs, 0);
  const greenVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: greenResult.state.mainRedDurationMs,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    greenVm.dodScorecard.items.find((i) => i.id === "merge-queue-health")
      ?.status,
    "pass",
  );

  const redPage1 = buildMainRunPage({
    startId: 5200,
    count: 100,
    startMs: observedMs,
    stepMs: hourMs,
  });
  const redPage2 = buildMainRunPage({
    startId: 5101,
    count: 100,
    startMs: observedMs - 99 * hourMs,
    stepMs: hourMs,
    conclusions: new Map([[5100, "failure"]]),
  });

  const redResult = await runPaginatedMainCycle({
    observedAt,
    onMainPage: (page) => {
      if (page === 1) {
        return new Response(JSON.stringify({ workflow_runs: redPage1 }), {
          status: 200,
        });
      }
      if (page === 2) {
        return new Response(JSON.stringify({ workflow_runs: redPage2 }), {
          status: 200,
        });
      }
      throw new Error(`unexpected page ${page} requested after early stop`);
    },
  });

  assert.deepEqual(redResult.requestedPages, [1, 2]);
  assert.equal(redResult.state.mainRedDurationMs, 3_600_000);
  const redVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: redResult.state.mainRedDurationMs,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    redVm.dodScorecard.items.find((i) => i.id === "merge-queue-health")?.status,
    "fail",
  );

  const shortPage2 = buildMainRunPage({
    startId: 5100,
    count: 40,
    startMs: observedMs - 100 * hourMs,
    stepMs: hourMs,
  });
  const shortHistoryResult = await runPaginatedMainCycle({
    observedAt,
    onMainPage: (page) => {
      if (page === 1) {
        return new Response(JSON.stringify({ workflow_runs: greenPage1 }), {
          status: 200,
        });
      }
      if (page === 2) {
        return new Response(JSON.stringify({ workflow_runs: shortPage2 }), {
          status: 200,
        });
      }
      throw new Error(`unexpected page ${page} after short page 2`);
    },
  });
  assert.deepEqual(shortHistoryResult.requestedPages, [1, 2]);
  assert.equal(shortHistoryResult.state.mainRedDurationMs, 0);
});

test("fetchMainBranchRuns fails closed to null (pending) when 5-page cap is exceeded or a page fetch fails, and succeeds when page 5 reaches windowStartMs", async () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const observedMs = Date.parse(observedAt);
  const fifteenMinMs = 15 * 60_000;

  const exceededResult = await runPaginatedMainCycle({
    observedAt,
    onMainPage: (page) => {
      if (page > 5) {
        throw new Error(`must cap pagination at 5 pages (got page ${page})`);
      }
      const pageRuns = buildMainRunPage({
        startId: 9000 - (page - 1) * 100,
        count: 100,
        startMs: observedMs - (page - 1) * 100 * fifteenMinMs,
        stepMs: fifteenMinMs,
      });
      return new Response(JSON.stringify({ workflow_runs: pageRuns }), {
        status: 200,
      });
    },
  });
  const greenBottlenecks = analyzeBottlenecks({
    observedAt,
    events: [{ kind: "merge-queue", evicted: false, residencyMs: 60_000 }],
  });
  assert.deepEqual(exceededResult.requestedPages, [1, 2, 3, 4, 5]);
  assert.equal(exceededResult.state.mainRedDurationMs, null);
  const pendingVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: exceededResult.state.mainRedDurationMs,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    pendingVm.dodScorecard.items.find((i) => i.id === "merge-queue-health")
      ?.status,
    "pending",
  );

  const twentyFiveMinMs = 25 * 60_000;
  const fifthPageCovered = await runPaginatedMainCycle({
    observedAt,
    onMainPage: (page) => {
      const pageRuns = buildMainRunPage({
        startId: 9000 - (page - 1) * 100,
        count: 100,
        startMs: observedMs - (page - 1) * 100 * twentyFiveMinMs,
        stepMs: twentyFiveMinMs,
      });
      return new Response(JSON.stringify({ workflow_runs: pageRuns }), {
        status: 200,
      });
    },
  });
  assert.deepEqual(fifthPageCovered.requestedPages, [1, 2, 3, 4, 5]);
  assert.equal(fifthPageCovered.state.mainRedDurationMs, 0);

  const failedPage2 = await runPaginatedMainCycle({
    observedAt,
    onMainPage: (page) => {
      if (page === 1) {
        const pageRuns = buildMainRunPage({
          startId: 9000,
          count: 100,
          startMs: observedMs,
          stepMs: fifteenMinMs,
        });
        return new Response(JSON.stringify({ workflow_runs: pageRuns }), {
          status: 200,
        });
      }
      if (page === 2) {
        return new Response("unprocessable pagination request", {
          status: 422,
        });
      }
      throw new Error(`must stop on page 2 error (got page ${page})`);
    },
  });
  assert.deepEqual(failedPage2.requestedPages, [1, 2]);
  assert.equal(failedPage2.state.mainRedDurationMs, null);
});
