import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "../../shared/contracts/index.ts";
import { computeKpiRollup } from "../../shared/kpi-rollup.ts";
import { buildConsoleOutcomeEvent } from "../../shared/telemetry-events.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.ts";
import {
  createGitHubEtagClient,
  createTelemetryCollector,
  deduplicateLatestCheckRuns,
  extractExecutionDurationMs,
  fetchRepoSnapshot,
  isMergeQueueGateWorkflow,
  mapWorkflowRunsToEvents,
} from "./index.ts";

const SHA = "e".repeat(40);

function readAppSlug(run: Record<string, unknown>): unknown {
  const app = run.app;
  return app !== null && typeof app === "object"
    ? (app as Record<string, unknown>).slug
    : undefined;
}

/**
 * Build a minimal valid uncompressed/deflated ZIP archive for testing artifact ingestion.
 */
function buildTestZip(
  files: readonly { readonly name: string; readonly content: string }[],
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const rawBuf = Buffer.from(file.content, "utf8");
    const compBuf = deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, compBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

test("deduplicateLatestCheckRuns and fetchRepoSnapshot drop superseded cancelled check runs regardless of response order", async () => {
  const olderCancelled = {
    id: 1001,
    name: "CI Status",
    status: "completed",
    conclusion: "cancelled",
    started_at: "2026-12-09T09:00:00Z",
    completed_at: "2026-12-09T09:01:00Z",
  };
  const newerSuccess = {
    id: 1002,
    name: "CI Status",
    status: "completed",
    conclusion: "success",
    started_at: "2026-12-09T09:05:00Z",
    completed_at: "2026-12-09T09:06:00Z",
  };
  const newerInProgress = {
    id: 1003,
    name: "Lint",
    status: "in_progress",
    conclusion: null,
    started_at: "2026-12-09T09:07:00Z",
    completed_at: null,
  };
  const olderLintCancelled = {
    id: 1000,
    name: "Lint",
    status: "completed",
    conclusion: "cancelled",
    started_at: "2026-12-09T09:00:00Z",
    completed_at: "2026-12-09T09:01:00Z",
  };
  const realUnsupersededCancel = {
    id: 1004,
    name: "Security",
    status: "completed",
    conclusion: "cancelled",
    started_at: "2026-12-09T09:02:00Z",
    completed_at: "2026-12-09T09:03:00Z",
  };

  for (const order of [
    [
      olderCancelled,
      newerSuccess,
      olderLintCancelled,
      newerInProgress,
      realUnsupersededCancel,
    ],
    [
      newerSuccess,
      olderCancelled,
      newerInProgress,
      olderLintCancelled,
      realUnsupersededCancel,
    ],
  ]) {
    const deduped = deduplicateLatestCheckRuns(order);
    const byName = new Map(deduped.map((c) => [c.name, c]));
    assert.equal(deduped.length, 3);
    assert.equal(byName.get("CI Status")?.conclusion, "success");
    assert.equal(byName.get("Lint")?.status, "in_progress");
    assert.equal(byName.get("Security")?.conclusion, "cancelled");
  }

  const tsOnly = deduplicateLatestCheckRuns([
    {
      name: "Tests",
      status: "completed",
      conclusion: "success",
      completed_at: "2026-12-09T10:05:00Z",
    },
    {
      name: "Tests",
      status: "completed",
      conclusion: "cancelled",
      completed_at: "2026-12-09T10:00:00Z",
    },
    {
      name: "Concurrent",
      status: "completed",
      conclusion: "cancelled",
      started_at: "2026-12-09T10:00:00Z",
      completed_at: "2026-12-09T10:05:00Z",
    },
    {
      name: "Concurrent",
      status: "in_progress",
      conclusion: null,
      started_at: "2026-12-09T10:04:00Z",
      completed_at: null,
    },
    {
      id: "2002",
      name: "StringId",
      status: "completed",
      conclusion: "success",
    },
    {
      id: "2001",
      name: "StringId",
      status: "completed",
      conclusion: "cancelled",
    },
  ]);
  const tsByName = new Map(tsOnly.map((c) => [c.name, c]));
  assert.equal(tsOnly.length, 3);
  assert.equal(tsByName.get("Tests")?.conclusion, "success");
  assert.equal(tsByName.get("Concurrent")?.status, "in_progress");
  assert.equal(tsByName.get("StringId")?.conclusion, "success");

  const client = createGitHubEtagClient({
    token: "ghs_dedupe_checks_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (
        target.endsWith(
          "/pulls?state=open&sort=updated&direction=desc&per_page=50",
        )
      ) {
        return new Response(
          JSON.stringify([
            {
              number: 21437,
              draft: false,
              head: { sha: SHA },
              base: { ref: "main" },
              created_at: "2026-12-09T08:50:00Z",
              updated_at: "2026-12-09T09:06:00Z",
            },
          ]),
          { status: 200 },
        );
      }
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 21437,
                      mergeable: "MERGEABLE",
                      reviewDecision: "APPROVED",
                      reviewThreads: { nodes: [] },
                    },
                  ],
                },
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (target.includes(`/commits/${SHA}/check-runs`)) {
        return new Response(
          JSON.stringify({ check_runs: [newerSuccess, olderCancelled] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const snap = await fetchRepoSnapshot(
    client,
    { owner: "acme", repo: "plugins" },
    "2026-12-09T09:10:00Z",
  );
  assert.equal(snap.prs.length, 1);
  assert.equal(snap.prs[0]?.checks.length, 1);
  assert.equal(snap.prs[0]?.checks[0]?.state, "SUCCESS");

  const report = analyzeBottlenecks({
    repoSnapshots: [snap],
    observedAt: "2026-12-09T09:10:00Z",
  });
  assert.deepEqual(
    report.bottlenecks.filter((b) => b.category === "pr-blocker"),
    [],
  );
});

test("deduplicateLatestCheckRuns groups by (app, name) across suites while keeping distinct apps with identical check names", () => {
  const actionsOlderSuiteCancelled = {
    id: 5001,
    name: "build",
    status: "completed",
    conclusion: "cancelled",
    app: { id: 15368, slug: "github-actions" },
    check_suite: { id: 8001 },
    started_at: "2026-12-09T09:00:00Z",
    completed_at: "2026-12-09T09:01:00Z",
  };
  const actionsNewerSuiteSuccess = {
    id: 5002,
    name: "build",
    status: "completed",
    conclusion: "success",
    app: { id: 15368, slug: "github-actions" },
    check_suite: { id: 8002 },
    started_at: "2026-12-09T09:05:00Z",
    completed_at: "2026-12-09T09:06:00Z",
  };
  const otherAppFailure = {
    id: 5003,
    name: "build",
    status: "completed",
    conclusion: "failure",
    app: { id: 99999, slug: "external-ci" },
    check_suite: { id: 8003 },
    started_at: "2026-12-09T09:04:00Z",
    completed_at: "2026-12-09T09:05:00Z",
  };

  for (const order of [
    [actionsOlderSuiteCancelled, actionsNewerSuiteSuccess, otherAppFailure],
    [otherAppFailure, actionsNewerSuiteSuccess, actionsOlderSuiteCancelled],
  ]) {
    const deduped = deduplicateLatestCheckRuns(order);
    assert.equal(deduped.length, 2);
    const byAppSlug = new Map(deduped.map((c) => [readAppSlug(c), c]));
    assert.equal(byAppSlug.get("github-actions")?.conclusion, "success");
    assert.equal(byAppSlug.get("external-ci")?.conclusion, "failure");
  }

  const slugOnly = deduplicateLatestCheckRuns([
    {
      id: 6001,
      name: "deploy-preview",
      status: "completed",
      conclusion: "success",
      app: { slug: "netlify" },
    },
    {
      id: 6002,
      name: "deploy-preview",
      status: "completed",
      conclusion: "failure",
      app: { slug: "vercel" },
    },
  ]);
  assert.equal(slugOnly.length, 2);
  assert.deepEqual(
    slugOnly.map((c) => [readAppSlug(c), c.conclusion]),
    [
      ["netlify", "success"],
      ["vercel", "failure"],
    ],
  );

  const appNameFallback = deduplicateLatestCheckRuns([
    {
      id: 7001,
      name: "lint",
      status: "completed",
      conclusion: "success",
      app: { name: "App One" },
    },
    {
      id: 7002,
      name: "lint",
      status: "completed",
      conclusion: "failure",
      app: { name: "App Two" },
    },
  ]);
  assert.equal(appNameFallback.length, 2);

  for (const order of [
    [
      {
        id: 8001,
        name: "build",
        status: "completed",
        conclusion: "cancelled",
        app: { slug: "github-actions" },
        check_suite: { id: 9001 },
      },
      {
        id: 8002,
        name: "build",
        status: "completed",
        conclusion: "success",
        app: { id: 15368, slug: "github-actions" },
        check_suite: { id: 9002 },
      },
    ],
    [
      {
        id: 8002,
        name: "build",
        status: "completed",
        conclusion: "success",
        app: { id: 15368, slug: "github-actions" },
        check_suite: { id: 9002 },
      },
      {
        id: 8001,
        name: "build",
        status: "completed",
        conclusion: "cancelled",
        app: { id: "", slug: "github-actions" },
        app_id: 15368,
        check_suite: { id: 9001 },
      },
    ],
  ]) {
    const mixed = deduplicateLatestCheckRuns(order);
    assert.equal(mixed.length, 1);
    assert.equal(mixed[0]?.id, 8002);
    assert.equal(mixed[0]?.conclusion, "success");
  }
});

test("mapWorkflowRunsToEvents tracks all merge_group CI gate workflows via denylist and excludes non-gating automerge helpers", () => {
  assert.equal(isMergeQueueGateWorkflow("pr-require-checks"), true);
  assert.equal(isMergeQueueGateWorkflow("PR-Require-Checks.yml"), true);
  assert.equal(isMergeQueueGateWorkflow("pr-check-managed-files.yml"), true);
  assert.equal(isMergeQueueGateWorkflow("run-checks"), true);
  assert.equal(isMergeQueueGateWorkflow("ci"), true);
  assert.equal(isMergeQueueGateWorkflow("lint.yml"), true);
  assert.equal(isMergeQueueGateWorkflow(".github/workflows/lint.yml"), true);
  assert.equal(isMergeQueueGateWorkflow("validate.yml"), true);
  assert.equal(isMergeQueueGateWorkflow("e2e.yml"), true);
  assert.equal(isMergeQueueGateWorkflow(""), false);
  assert.equal(isMergeQueueGateWorkflow(".github/workflows/"), false);
  assert.equal(isMergeQueueGateWorkflow(".github/workflows/.yml"), false);
  assert.equal(
    isMergeQueueGateWorkflow("pr-automerge-dependabot-queue"),
    false,
  );
  assert.equal(
    isMergeQueueGateWorkflow("pr-automerge-dependabot-queue.yml"),
    false,
  );
  assert.equal(
    isMergeQueueGateWorkflow(
      ".github/workflows/pr-automerge-dependabot-queue.yml",
    ),
    false,
  );
  assert.equal(isMergeQueueGateWorkflow("pr-automerge-dependabot"), false);
  assert.equal(
    isMergeQueueGateWorkflow(".github/workflows/pr-automerge-dependabot.yaml"),
    false,
  );
  assert.equal(isMergeQueueGateWorkflow("automerge-dependabot-queue"), false);
  assert.equal(isMergeQueueGateWorkflow("automerge-dependabot"), false);

  const events = mapWorkflowRunsToEvents(
    [
      {
        id: 2001,
        path: ".github/workflows/pr-require-checks.yml",
        status: "completed",
        conclusion: "success",
        event: "merge_group",
        run_started_at: "2026-12-09T10:00:00Z",
        updated_at: "2026-12-09T10:02:00Z",
      },
      {
        id: 2002,
        path: ".github/workflows/pr-automerge-dependabot-queue.yml",
        status: "completed",
        conclusion: "failure",
        event: "merge_group",
        run_started_at: "2026-12-09T10:02:00Z",
        updated_at: "2026-12-09T10:02:15Z",
      },
      {
        id: 2003,
        path: ".github/workflows/pr-automerge-dependabot.yml",
        status: "completed",
        conclusion: "cancelled",
        event: "merge_group",
        run_started_at: "2026-12-09T10:03:00Z",
        updated_at: "2026-12-09T10:03:05Z",
      },
      {
        id: 2004,
        path: ".github/workflows/lint.yml",
        status: "completed",
        conclusion: "timed_out",
        event: "merge_group",
        run_started_at: "2026-12-09T10:05:00Z",
        updated_at: "2026-12-09T10:15:00Z",
      },
      {
        id: 2005,
        path: ".github/workflows/validate.yml",
        status: "completed",
        conclusion: "startup_failure",
        event: "merge_group",
        run_started_at: "2026-12-09T10:16:00Z",
        updated_at: "2026-12-09T10:16:05Z",
      },
      {
        id: 2006,
        path: ".github/workflows/e2e.yml",
        status: "completed",
        conclusion: "failure",
        event: "merge_group",
        run_started_at: "2026-12-09T10:17:00Z",
        updated_at: "2026-12-09T10:19:00Z",
      },
      {
        id: 2007,
        path: ".github/workflows/pr-check-managed-files.yml",
        status: "completed",
        conclusion: "success",
        event: "merge_group",
        run_started_at: "2026-12-09T10:19:00Z",
        updated_at: "2026-12-09T10:19:30Z",
      },
    ],
    "acme/app",
    new Set(),
    new Set(),
    "2026-12-09T10:20:00Z",
  );

  const mqEvents = events.filter((e) => e.kind === "merge-queue");
  assert.equal(mqEvents.length, 5);
  assert.deepEqual(
    mqEvents.map((e) => [e.runId, e.workflow, e.evicted]),
    [
      [2001, "pr-require-checks", false],
      [2004, "lint", true],
      [2005, "validate", true],
      [2006, "e2e", true],
      [2007, "pr-check-managed-files", false],
    ],
  );

  const cleanEvents = mapWorkflowRunsToEvents(
    [
      {
        id: 2010,
        path: ".github/workflows/pr-require-checks.yml",
        status: "completed",
        conclusion: "success",
        event: "merge_group",
        run_started_at: "2026-12-09T10:00:00Z",
        updated_at: "2026-12-09T10:01:00Z",
      },
      {
        id: 2011,
        path: ".github/workflows/pr-automerge-dependabot-queue.yml",
        status: "completed",
        conclusion: "failure",
        event: "merge_group",
        run_started_at: "2026-12-09T10:01:00Z",
        updated_at: "2026-12-09T10:01:10Z",
      },
    ],
    "acme/app",
    new Set(),
    new Set(),
    "2026-12-09T10:20:00Z",
  );
  const rollup = computeKpiRollup(cleanEvents, {
    generatedAt: "2026-12-09T10:20:00Z",
  });
  assert.equal(rollup.mergeQueue.enqueuedCount, 1);
  assert.equal(rollup.mergeQueue.evictedCount, 0);
  assert.equal(rollup.mergeQueue.evictionRate, 0);
});

test("extractExecutionDurationMs and telemetry collection measure run_started_at -> updated_at and deduplicate OTel checks spans", async () => {
  assert.equal(
    extractExecutionDurationMs({
      created_at: "2026-12-09T10:00:00Z",
      run_started_at: "2026-12-09T10:11:30Z",
      updated_at: "2026-12-09T10:13:00Z",
    }),
    90_000,
  );
  assert.equal(
    extractExecutionDurationMs({
      created_at: "2026-12-09T10:00:00Z",
      run_started_at: "2026-12-09T10:12:00Z",
      updated_at: "2026-12-09T10:12:00Z",
    }),
    0,
  );
  assert.equal(
    extractExecutionDurationMs({
      created_at: "2026-12-09T10:00:00Z",
      run_started_at: null,
      updated_at: "2026-12-09T10:12:00Z",
    }),
    null,
  );

  const ctxFast = deriveTraceContext({
    stage: "checks",
    runId: "8001",
    runAttempt: 1,
  });
  const ctxSlow = deriveTraceContext({
    stage: "checks",
    runId: "8002",
    runAttempt: 1,
  });
  const zeroNs = String(
    BigInt(Date.parse("2026-12-09T10:13:00Z")) * 1_000_000n,
  );
  const fastZip = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: `${JSON.stringify(
        buildOtlpSpanRecord({
          traceparent: ctxFast.traceparent,
          spanName: "automation.checks.checks",
          startTimeUnixNano: zeroNs,
          endTimeUnixNano: zeroNs,
          statusCode: "OK",
          attributes: buildAutomationSpanAttributes({
            capability: "repository-checks",
            stage: "checks",
            harness: "claude-code",
            provider: "anthropic",
            workType: "triage",
            capabilityTier: "balanced",
            routingEnforcement: "catalog-enforced",
            stopReason: "completed",
            status: "pass",
            runId: "8001",
            model: "claude-sonnet-4-6",
            turnsUsed: 0,
            durationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
          }),
        }),
      )}\n${JSON.stringify(
        buildConsoleOutcomeEvent({
          lane: "checks",
          stage: "checks",
          outcome: "success",
          traceId: ctxFast.traceId,
          spanId: ctxFast.spanId,
          runId: 8001,
          durationMs: 0,
          recordedAt: "2026-12-09T10:13:00Z",
        }),
      )}\n`,
    },
  ]);
  const slowZip = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: `${JSON.stringify({
        ...buildConsoleOutcomeEvent({
          lane: "checks",
          stage: "checks",
          outcome: "success",
          traceId: ctxSlow.traceId,
          spanId: ctxSlow.spanId,
          runId: 8002,
          durationMs: 0,
          recordedAt: "2026-12-09T10:27:00Z",
        }),
        repository: "unknown",
      })}\n`,
    },
  ]);

  const client = createGitHubEtagClient({
    token: "ghs_perf_dedupe_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("/actions/artifacts?")) {
        return new Response(
          JSON.stringify({
            artifacts: [
              {
                id: 9101,
                name: "automation-telemetry-checks-8001-1",
                expired: false,
                workflow_run: { id: 8001 },
              },
              {
                id: 9102,
                name: "automation-telemetry-checks-8002-1",
                expired: false,
                workflow_run: { id: 8002 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/actions/artifacts/9101/zip")) {
        return new Response(Buffer.from(fastZip), { status: 200 });
      }
      if (target.endsWith("/actions/artifacts/9102/zip")) {
        return new Response(Buffer.from(slowZip), { status: 200 });
      }
      if (target.includes("/actions/runs?per_page=")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 8001,
                name: "PR Require Checks",
                path: ".github/workflows/pr-require-checks.yml",
                html_url: "https://github.com/acme/app/actions/runs/8001",
                status: "completed",
                conclusion: "success",
                event: "pull_request",
                created_at: "2026-12-09T10:00:00Z",
                run_started_at: "2026-12-09T10:11:30Z",
                updated_at: "2026-12-09T10:13:00Z",
              },
              {
                id: 8002,
                name: "PR Require Checks",
                path: ".github/workflows/pr-require-checks.yml",
                html_url: "https://github.com/acme/app/actions/runs/8002",
                status: "completed",
                conclusion: "success",
                event: "pull_request",
                created_at: "2026-12-09T10:15:00Z",
                run_started_at: "2026-12-09T10:21:00Z",
                updated_at: "2026-12-09T10:27:00Z",
              },
              {
                id: 8003,
                name: "PR Require Checks",
                path: ".github/workflows/pr-require-checks.yml",
                html_url: "https://github.com/acme/app/actions/runs/8003",
                status: "completed",
                conclusion: "skipped",
                event: "pull_request",
                created_at: "2026-12-09T10:00:00Z",
                run_started_at: "2026-12-09T10:14:00Z",
                updated_at: "2026-12-09T10:14:00Z",
              },
              {
                id: 8004,
                name: "PR Require Checks",
                path: ".github/workflows/pr-require-checks.yml",
                html_url: "https://github.com/acme/app/actions/runs/8004",
                status: "completed",
                conclusion: "cancelled",
                event: "pull_request",
                created_at: "2026-12-09T10:00:00Z",
                run_started_at: null,
                updated_at: "2026-12-09T10:15:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/workflows/")) {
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
    observedAt: "2026-12-09T10:30:00Z",
  });

  const laneOutcomes = events.filter((e) => e.kind === "lane-outcome");
  assert.equal(laneOutcomes.length, 2);
  for (const outcome of laneOutcomes) {
    assert.equal(outcome.repository, "acme/app");
  }
  interface OtlpEnvelope {
    readonly resourceSpans?: readonly {
      readonly scopeSpans?: readonly {
        readonly spans?: readonly {
          readonly startTimeUnixNano: string;
          readonly endTimeUnixNano: string;
        }[];
      }[];
    }[];
  }
  const fastSpanRec = events.find((e) => Array.isArray(e.resourceSpans)) as
    | OtlpEnvelope
    | undefined;
  const fastSpan = fastSpanRec?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
  assert.ok(fastSpan);
  assert.equal(
    Number(
      (BigInt(fastSpan.endTimeUnixNano) - BigInt(fastSpan.startTimeUnixNano)) /
        1_000_000n,
    ),
    90_000,
  );

  const report = analyzeBottlenecks({
    events,
    observedAt: "2026-12-09T10:30:00Z",
  });
  assert.equal(report.kpiRollup.perfBudget.checksCount, 2);
  assert.equal(report.kpiRollup.perfBudget.budgetBreaches, 1);
  assert.equal(report.kpiRollup.perfBudget.maxDurationMs, 360_000);

  const perfFinding = report.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget",
  );
  assert.ok(perfFinding);
  assert.equal(perfFinding.repository, "acme/app");
  assert.equal(perfFinding.topOffenders?.length, 1);
  assert.equal(perfFinding.topOffenders?.[0]?.job, "PR Require Checks");
  assert.equal(perfFinding.topOffenders?.[0]?.repository, "acme/app");
  assert.equal(perfFinding.topOffenders?.[0]?.durationMs, 360_000);
});

test("createGitHubEtagClient bounds etagCache with LRU eviction and promotes 304 hits", async () => {
  const seenIfNoneMatch: Record<string, string[]> = {};
  const client = createGitHubEtagClient({
    token: "ghs_lru_etag_token",
    maxEtagCacheEntries: 3,
    fetchImpl: async (url, init) => {
      const target = String(url);
      const key = new URL(target).pathname;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const inm = headers["if-none-match"] ?? "";
      seenIfNoneMatch[key] = [...(seenIfNoneMatch[key] ?? []), inm];
      const expectedEtag = `"etag-${key}"`;
      if (inm === expectedEtag) {
        return new Response(null, {
          status: 304,
          headers: { etag: expectedEtag },
        });
      }
      return new Response(JSON.stringify({ key }), {
        status: 200,
        headers: { etag: expectedEtag },
      });
    },
  });

  await client.getJson("/a");
  await client.getJson("/b");
  await client.getJson("/c");
  assert.equal(client.getEtagCacheSize?.(), 3);

  const hitA = await client.getJson("/a");
  assert.equal(hitA.fromCache, true);
  assert.equal(hitA.status, 304);
  assert.equal(client.getEtagCacheSize?.(), 3);

  await client.getJson("/d");
  assert.equal(client.getEtagCacheSize?.(), 3);

  const recheckA = await client.getJson("/a");
  const recheckC = await client.getJson("/c");
  const recheckD = await client.getJson("/d");
  assert.equal(recheckA.fromCache, true);
  assert.equal(recheckC.fromCache, true);
  assert.equal(recheckD.fromCache, true);

  const recheckB = await client.getJson("/b");
  assert.equal(recheckB.fromCache, false);
  assert.equal(recheckB.status, 200);
  assert.deepEqual(seenIfNoneMatch["/b"], ["", ""]);

  const boundedClient = createGitHubEtagClient({
    token: "ghs_lru_bound_token",
    maxEtagCacheEntries: 10,
    fetchImpl: async (url) =>
      new Response(JSON.stringify({ url: String(url) }), {
        status: 200,
        headers: { etag: `"e-${String(url)}"` },
      }),
  });
  for (let i = 0; i < 50; i += 1) {
    await boundedClient.getJson(`/items/${i}`);
  }
  assert.equal(boundedClient.getEtagCacheSize?.(), 10);

  const clampedClient = createGitHubEtagClient({
    token: "ghs_lru_clamp_token",
    maxEtagCacheEntries: 0,
    fetchImpl: async (url) =>
      new Response(JSON.stringify({ url: String(url) }), {
        status: 200,
        headers: { etag: `"e-${String(url)}"` },
      }),
  });
  await clampedClient.getJson("/one");
  await clampedClient.getJson("/two");
  assert.equal(clampedClient.getEtagCacheSize?.(), 1);
});
