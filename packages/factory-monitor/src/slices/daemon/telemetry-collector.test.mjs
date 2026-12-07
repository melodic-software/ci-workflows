import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import {
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  computeKpiRollup,
  deriveTraceContext,
} from "@melodic-software/factory-core";
import { summarizeLifecycleStages } from "../dashboard/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import {
  buildSnapshotPrCiHoldEvents,
  computeMainRedDurationMs,
  createGitHubEtagClient,
  createTelemetryCollector,
  extractMainBranchCiEvents,
  extractZipEntries,
  fetchRepoSnapshot,
  mapClosedPrsToEvents,
  mapWorkflowRunsToEvents,
  parseJsonlText,
} from "./index.mjs";

const SHA = "a".repeat(40);

/**
 * Build a minimal valid ZIP archive with stored (method 0) and/or deflated (method 8) entries.
 * @param {readonly { name: string; content: string | Uint8Array; method?: 0 | 8 }[]} entries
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
    const rawBuf =
      typeof item.content === "string"
        ? Buffer.from(item.content, "utf8")
        : Buffer.from(item.content);
    const method = item.method ?? 8;
    const compBuf = method === 8 ? deflateRawSync(rawBuf) : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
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
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

test("extractZipEntries unpacks stored (method 0) and deflated (method 8) entries and rejects corrupt buffers", () => {
  const zip = buildTestZip([
    { name: "nested/", content: "", method: 0 },
    {
      name: "stored.jsonl",
      content: '{"kind":"e2e-lead-time","leadTimeMs":120000}\n',
      method: 0,
    },
    {
      name: "deflated.jsonl",
      content:
        '{"kind":"pr-merge","autonomous":true,"reverted":false}\nnot-valid-json\n{"kind":"perf-check","durationMs":4500}\n',
      method: 8,
    },
  ]);

  const extracted = extractZipEntries(zip);
  assert.equal(extracted.length, 2);
  const byName = new Map(
    extracted.map((e) => [e.name, Buffer.from(e.data).toString("utf8")]),
  );
  assert.equal(parseJsonlText(byName.get("stored.jsonl") ?? "").length, 1);
  assert.equal(parseJsonlText(byName.get("deflated.jsonl") ?? "").length, 2);

  assert.throws(
    () => extractZipEntries(new Uint8Array([1, 2, 3, 4])),
    /Invalid ZIP archive/u,
  );
});

test("GitHubEtagClient.downloadBinary follows 302 redirect WITHOUT leaking Authorization header", async () => {
  const zipBytes = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: '{"kind":"perf-check","durationMs":1000}\n',
      method: 8,
    },
  ]);
  /** @type {{ url: string; headers: Record<string, string>; redirect: string | undefined }[]} */
  const calls = [];

  const client = createGitHubEtagClient({
    token: "ghs_secret_redirect_token_999",
    fetchImpl: async (url, init) => {
      const target = String(url);
      const headers = /** @type {Record<string, string>} */ (
        init?.headers ?? {}
      );
      calls.push({ url: target, headers, redirect: init?.redirect });
      if (target.includes("api.github.com")) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://pipelines.blob.example.test/artifacts/555.zip?sig=abc",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4990",
          },
        });
      }
      return new Response(Buffer.from(zipBytes), { status: 200 });
    },
  });

  const downloaded = await client.downloadBinary?.(
    "/repos/acme/app/actions/artifacts/555/zip",
  );
  assert.ok(downloaded instanceof Uint8Array);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.redirect, "manual");
  assert.equal(
    calls[0]?.headers.authorization,
    "Bearer ghs_secret_redirect_token_999",
  );
  assert.equal(
    calls[1]?.url,
    "https://pipelines.blob.example.test/artifacts/555.zip?sig=abc",
  );
  assert.equal(calls[1]?.headers.authorization, undefined);
  assert.equal(extractZipEntries(downloaded).length, 1);

  let untrustedFetchCalled = false;
  const guardedClient = createGitHubEtagClient({
    token: "ghs_secret_guard_token_123",
    fetchImpl: async () => {
      untrustedFetchCalled = true;
      return new Response("", { status: 200 });
    },
  });
  for (const badTarget of [
    "https://attacker.example.test/repos/acme/app/actions/artifacts/1/zip",
    "http://api.github.com/repos/acme/app/actions/artifacts/1/zip",
    "//attacker.example.test/leak.zip",
  ]) {
    await assert.rejects(
      () => guardedClient.downloadBinary?.(badTarget) ?? Promise.resolve(),
      /Refused binary download for untrusted origin/u,
    );
  }
  assert.equal(untrustedFetchCalled, false);
});

test("createTelemetryCollector collects all 7 lifecycle runs, OTel artifact ZIPs with LRU/ETag dedup, merged PRs, CI-hold churn, and concurrency", async () => {
  const artCtx = deriveTraceContext({
    entityKind: "pr",
    entityId: 42,
    stage: "work",
    runId: 1003,
    runAttempt: 1,
  });
  const artifactSpan = buildOtlpSpanRecord({
    traceId: artCtx.traceId,
    spanId: artCtx.spanId,
    name: "factory.work.artifact",
    startTimeUnixNano: String(
      BigInt(Date.parse("2026-12-05T11:00:00Z")) * 1_000_000n,
    ),
    endTimeUnixNano: String(
      BigInt(Date.parse("2026-12-05T11:01:30Z")) * 1_000_000n,
    ),
    status: "ok",
    attributes: buildFactorySpanAttributes({
      pipelineName: "factory-work",
      taskName: "factory-work",
      runId: 1003,
      taskResult: "success",
      stage: "work",
      entityKind: "pr",
      entityId: 42,
    }),
  });
  const artifactOutcome = buildLaneOutcomeEvent({
    lane: "factory-work",
    stage: "work",
    outcome: "success",
    traceId: artCtx.traceId,
    spanId: artCtx.spanId,
    runId: 1003,
    entityKind: "pr",
    entityId: 42,
    durationMs: 90_000,
    inputTokens: 12_000,
    outputTokens: 3_000,
    cacheReadTokens: 6_000,
    costUsd: 0.08,
    recordedAt: "2026-12-05T11:01:30Z",
  });
  const artifactZip = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: `${JSON.stringify(artifactSpan)}\n${JSON.stringify(artifactOutcome)}\n`,
      method: 8,
    },
  ]);

  let zipDownloads = 0;
  let runsCalls = 0;
  const workflowRuns = [
    {
      id: 1001,
      path: ".github/workflows/factory-intake.yml",
      status: "completed",
      conclusion: "success",
      event: "issues",
      run_started_at: "2026-12-05T10:00:00Z",
      updated_at: "2026-12-05T10:00:30Z",
      display_title: "Triage #15",
    },
    {
      id: 1002,
      path: ".github/workflows/factory-dossier.yml",
      status: "completed",
      conclusion: "skipped",
      event: "issues",
      run_started_at: "2026-12-05T10:05:00Z",
      updated_at: "2026-12-05T10:05:10Z",
    },
    {
      id: 1003,
      path: ".github/workflows/factory-work.yml",
      status: "completed",
      conclusion: "success",
      event: "workflow_dispatch",
      run_started_at: "2026-12-05T11:00:00Z",
      updated_at: "2026-12-05T11:01:30Z",
      pull_requests: [{ number: 42 }],
    },
    {
      id: 1004,
      path: ".github/workflows/factory-pr-pipeline.yml",
      status: "completed",
      conclusion: "success",
      event: "pull_request",
      run_started_at: "2026-12-05T11:10:00Z",
      updated_at: "2026-12-05T11:12:00Z",
      pull_requests: [{ number: 42 }],
    },
    {
      id: 1005,
      path: ".github/workflows/factory-pr-pipeline-unblock.yml",
      status: "completed",
      conclusion: "failure",
      event: "workflow_dispatch",
      run_started_at: "2026-12-05T11:15:00Z",
      updated_at: "2026-12-05T11:16:00Z",
      pull_requests: [{ number: 42 }],
    },
    {
      id: 1006,
      path: ".github/workflows/factory-pr-pipeline-merge.yml",
      status: "completed",
      conclusion: "success",
      event: "pull_request",
      run_started_at: "2026-12-05T11:20:00Z",
      updated_at: "2026-12-05T11:20:20Z",
      pull_requests: [{ number: 42 }],
    },
    {
      id: 1007,
      path: ".github/workflows/factory-sweep.yml",
      status: "completed",
      conclusion: "cancelled",
      event: "schedule",
      run_started_at: "2026-12-05T11:25:00Z",
      updated_at: "2026-12-05T11:25:40Z",
    },
    {
      id: 1008,
      path: ".github/workflows/pr-require-checks.yml",
      status: "completed",
      conclusion: "success",
      event: "pull_request",
      run_started_at: "2026-12-05T11:26:00Z",
      updated_at: "2026-12-05T11:27:00Z",
    },
    {
      id: 1009,
      path: ".github/workflows/factory-checks.yml",
      status: "completed",
      conclusion: "failure",
      event: "merge_group",
      run_started_at: "2026-12-05T11:28:00Z",
      updated_at: "2026-12-05T11:30:00Z",
    },
  ];

  const closedPrs = [
    {
      number: 41,
      title: "feat: autonomous factory change",
      created_at: "2026-12-05T08:00:00Z",
      merged_at: "2026-12-05T09:00:00Z",
      head: { ref: "factory/issue-41" },
      user: { type: "User" },
      auto_merge: null,
    },
    {
      number: 40,
      title: "Revert: rollback bad config",
      created_at: "2026-12-05T07:00:00Z",
      merged_at: "2026-12-05T07:30:00Z",
      head: { ref: "fix/manual" },
      user: { type: "User" },
      auto_merge: null,
    },
    {
      number: 39,
      title: "chore(deps): bump tool",
      created_at: "2026-12-05T06:00:00Z",
      merged_at: "2026-12-05T06:10:00Z",
      head: { ref: "dependabot/npm/tool" },
      user: { type: "Bot" },
      auto_merge: { enabled_by: { login: "bot" } },
    },
    {
      number: 38,
      title: "closed without merge",
      created_at: "2026-12-05T05:00:00Z",
      merged_at: null,
      head: { ref: "feat/abandoned" },
      user: { type: "User" },
    },
  ];

  const client = createGitHubEtagClient({
    token: "ghs_test_telemetry_token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      const headers = /** @type {Record<string, string>} */ (
        init?.headers ?? {}
      );
      if (target.includes("/actions/runs")) {
        runsCalls += 1;
        if (headers["if-none-match"] === '"runs-v1"') {
          return new Response(null, {
            status: 304,
            headers: { etag: '"runs-v1"' },
          });
        }
        return new Response(JSON.stringify({ workflow_runs: workflowRuns }), {
          status: 200,
          headers: { etag: '"runs-v1"' },
        });
      }
      if (target.includes("/actions/artifacts?")) {
        if (headers["if-none-match"] === '"arts-v1"') {
          return new Response(null, {
            status: 304,
            headers: { etag: '"arts-v1"' },
          });
        }
        return new Response(
          JSON.stringify({
            artifacts: [
              {
                id: 701,
                name: "factory-telemetry-work-1003-1",
                expired: false,
                workflow_run: { id: 1003 },
              },
              {
                id: 702,
                name: "factory-otel-expired",
                expired: true,
              },
              {
                id: 703,
                name: "unrelated-build-log",
                expired: false,
              },
            ],
          }),
          { status: 200, headers: { etag: '"arts-v1"' } },
        );
      }
      if (target.endsWith("/actions/artifacts/701/zip")) {
        zipDownloads += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "https://blob.example.test/701.zip" },
        });
      }
      if (target === "https://blob.example.test/701.zip") {
        assert.equal(headers.authorization, undefined);
        return new Response(Buffer.from(artifactZip), { status: 200 });
      }
      if (target.includes("/pulls?state=closed")) {
        if (headers["if-none-match"] === '"closed-v1"') {
          return new Response(null, {
            status: 304,
            headers: { etag: '"closed-v1"' },
          });
        }
        return new Response(JSON.stringify(closedPrs), {
          status: 200,
          headers: { etag: '"closed-v1"' },
        });
      }
      return new Response("{}", { status: 404 });
    },
  });

  const snapshots = [
    {
      owner: "acme",
      repo: "app",
      observedAt: "2026-12-05T12:00:00Z",
      activeWipSlots: 2,
      maxConcurrent: 4,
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
              state: /** @type {"FAILURE"} */ ("FAILURE"),
            },
          ],
          unresolvedThreads: [],
          hadPreviousPassingCi: true,
          ownerGatePending: false,
        },
        {
          number: 43,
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
      ],
    },
  ];

  const collector = createTelemetryCollector({
    client,
    maxArtifactCacheSize: 2,
  });
  const events1 = await collector.collectCycle({
    targets: [{ owner: "acme", repo: "app" }],
    snapshots,
    observedAt: "2026-12-05T12:00:00Z",
  });

  assert.equal(zipDownloads, 1);
  assert.equal(collector.getArtifactCacheSize(), 1);

  const rollup1 = computeKpiRollup(events1, {
    generatedAt: "2026-12-05T12:00:00Z",
  });
  assert.equal(rollup1.workflowSkipRepeat.totalRuns, 7);
  assert.equal(rollup1.workflowSkipRepeat.skippedRuns, 1);
  assert.equal(rollup1.workflowSkipRepeat.repeatRuns, 0);
  assert.equal(rollup1.e2eLeadTime.count, 3);
  assert.equal(rollup1.e2eLeadTime.p50Ms, 1_800_000);
  assert.equal(rollup1.autonomousMerge.totalMerges, 3);
  assert.equal(rollup1.autonomousMerge.autonomousMerges, 2);
  assert.equal(rollup1.postMergeRevert.revertedMerges, 1);
  assert.equal(rollup1.mergeQueue.enqueuedCount, 1);
  assert.equal(rollup1.mergeQueue.evictedCount, 1);
  assert.equal(rollup1.mergeQueue.residencyP50Ms, 120_000);
  assert.equal(rollup1.tokenUsage.totalInputTokens, 12_000);
  assert.equal(rollup1.tokenUsage.totalOutputTokens, 3_000);
  assert.equal(rollup1.tokenUsage.totalCostUsd, 0.08);
  assert.equal(rollup1.prCiHoldChurn.totalPrs, 2);
  assert.equal(rollup1.prCiHoldChurn.ciHoldEvents, 1);
  assert.equal(rollup1.prCiHoldChurn.rechecksAfterHold, 1);
  assert.equal(rollup1.concurrencySaturation.samples, 1);
  assert.equal(rollup1.concurrencySaturation.maxActiveSlots, 2);
  assert.equal(rollup1.concurrencySaturation.maxConcurrent, 4);
  assert.equal(rollup1.concurrencySaturation.avgUtilization, 0.5);
  assert.ok(rollup1.perfBudget.checksCount >= 9);

  const traces = queryTraces(events1, { observedAt: "2026-12-05T12:00:00Z" });
  const status = computeFleetStatus(snapshots, {
    observedAt: "2026-12-05T12:00:00Z",
  });
  const stages = summarizeLifecycleStages(traces, status, rollup1);
  assert.equal(stages.length, 7);
  for (const stage of stages) {
    assert.ok(
      stage.spanCount >= 1,
      `expected live span for lifecycle stage ${stage.id}`,
    );
  }
  const workStage = stages.find((s) => s.id === "work");
  assert.equal(
    traces.traces
      .flatMap((t) => t.spans)
      .filter((s) => s.name === "factory-work (acme/app)").length,
    0,
  );
  assert.ok((workStage?.spanCount ?? 0) >= 1);

  const events2 = await collector.collectCycle({
    targets: [{ owner: "acme", repo: "app" }],
    snapshots,
    observedAt: "2026-12-05T12:01:00Z",
  });
  assert.equal(runsCalls, 2);
  assert.equal(zipDownloads, 1);
  assert.equal(client.getBudgetState().notModifiedHits, 3);
  const rollup2 = computeKpiRollup(events2, {
    generatedAt: "2026-12-05T12:01:00Z",
  });
  assert.equal(rollup2.concurrencySaturation.samples, 2);
});

test("fetchRepoSnapshot counts strictly native Work status = agent-ready via GraphQL with zero REST label fallback", async () => {
  let restIssuesCalled = false;
  const gqlClient = createGitHubEtagClient({
    token: "ghs_native_field_token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        assert.match(String(body.query), /issueFieldValues/u);
        assert.doesNotMatch(String(body.query), /labels\(/u);
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  nodes: [
                    {
                      number: 1,
                      issueFieldValues: {
                        nodes: [
                          {
                            name: "agent-ready",
                            field: { name: "Work status" },
                          },
                        ],
                      },
                    },
                    {
                      number: 2,
                      labels: { nodes: [{ name: "agent-ready" }] },
                      issueFieldValues: { nodes: [] },
                    },
                    {
                      number: 3,
                      issueFieldValues: {
                        nodes: [
                          { name: "backlog", field: { name: "Work status" } },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (target.includes("/issues?")) {
        restIssuesCalled = true;
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const snap = await fetchRepoSnapshot(
    gqlClient,
    { owner: "acme", repo: "native" },
    "2026-12-05T12:00:00Z",
    {
      repository: "acme/native",
      hasFactoryConfig: true,
      configValid: true,
      configError: null,
      enabledStages: ["intake", "work"],
      disabledStages: [],
      conwipEnabled: true,
      conwipLowWater: 10,
      conwipHighWater: 25,
      defaultAdapter: "claude",
      configuredReviewers: [],
      executionMode: "parallel",
      runnerDefault: "ubuntu-24.04",
    },
  );
  assert.equal(restIssuesCalled, false);
  assert.equal(snap.openReadyIssues, 1);
  assert.equal(snap.maxConcurrent, 4);

  const explicitCapSnap = await fetchRepoSnapshot(
    gqlClient,
    { owner: "acme", repo: "native", maxConcurrent: 6 },
    "2026-12-05T12:00:00Z",
  );
  assert.equal(explicitCapSnap.maxConcurrent, 6);

  /** @type {string[]} */
  const warnings = [];
  let errorRestIssuesCalled = false;
  const failingGqlClient = createGitHubEtagClient({
    token: "ghs_failing_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        return new Response("upstream error", { status: 422 });
      }
      if (target.includes("/issues?")) {
        errorRestIssuesCalled = true;
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });
  const failedSnap = await fetchRepoSnapshot(
    failingGqlClient,
    { owner: "acme", repo: "broken" },
    "2026-12-05T12:00:00Z",
    undefined,
    (msg) => warnings.push(msg),
  );
  assert.equal(errorRestIssuesCalled, false);
  assert.equal(failedSnap.openReadyIssues, 0);
  assert.equal(
    warnings.some((m) => m.includes("agent-ready issues fetch failed")),
    true,
  );
});

test("mapWorkflowRunsToEvents scopes synthetic traceId by repository so identical PR/issue numbers across repos never collide", () => {
  const empty = new Set();
  const observedAt = "2026-12-05T12:00:00Z";
  const repoAEvents = mapWorkflowRunsToEvents(
    [
      {
        id: 2001,
        path: ".github/workflows/factory-work.yml",
        status: "completed",
        conclusion: "success",
        run_started_at: "2026-12-05T11:00:00Z",
        updated_at: "2026-12-05T11:01:00Z",
        pull_requests: [{ number: 42 }],
      },
      {
        id: 2002,
        path: ".github/workflows/factory-pr-pipeline.yml",
        status: "completed",
        conclusion: "success",
        run_started_at: "2026-12-05T11:02:00Z",
        updated_at: "2026-12-05T11:03:00Z",
        pull_requests: [{ number: 42 }],
      },
    ],
    "acme/alpha",
    empty,
    empty,
    observedAt,
  );
  const repoBEvents = mapWorkflowRunsToEvents(
    [
      {
        id: 3001,
        path: ".github/workflows/factory-work.yml",
        status: "completed",
        conclusion: "success",
        run_started_at: "2026-12-05T11:00:00Z",
        updated_at: "2026-12-05T11:01:00Z",
        pull_requests: [{ number: 42 }],
      },
    ],
    "acme/beta",
    empty,
    empty,
    observedAt,
  );

  const report = queryTraces([...repoAEvents, ...repoBEvents], { observedAt });
  assert.equal(report.traces.length, 2);
  const alphaTrace = report.traces.find((t) =>
    t.spans.some((s) => s.name.includes("acme/alpha")),
  );
  const betaTrace = report.traces.find((t) =>
    t.spans.some((s) => s.name.includes("acme/beta")),
  );
  assert.ok(alphaTrace && betaTrace);
  assert.notEqual(alphaTrace.traceId, betaTrace.traceId);
  assert.equal(alphaTrace.spanCount, 2);
  assert.equal(betaTrace.spanCount, 1);
});

test("createTelemetryCollector applies snapshot pr-ci-hold fallback per (repository, prNumber) without suppressing other PRs or repos", async () => {
  const repoAArtifactZip = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: `${JSON.stringify({
        kind: "pr-ci-hold",
        prNumber: 42,
        held: true,
        holdCount: 2,
        recheckCount: 1,
      })}\n`,
      method: 8,
    },
  ]);

  const client = createGitHubEtagClient({
    token: "ghs_mixed_ci_hold_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("/repos/acme/alpha/actions/artifacts?")) {
        return new Response(
          JSON.stringify({
            artifacts: [
              {
                id: 901,
                name: "factory-telemetry-pr-pipeline-42-1",
                expired: false,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/repos/acme/alpha/actions/artifacts/901/zip")) {
        return new Response(Buffer.from(repoAArtifactZip), { status: 200 });
      }
      if (target.includes("/actions/artifacts?")) {
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (target.includes("/actions/runs?")) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const makePr = (
    /** @type {number} */ number,
    /** @type {boolean} */ fail,
  ) => ({
    number,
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
        state: /** @type {"FAILURE" | "SUCCESS"} */ (
          fail ? "FAILURE" : "SUCCESS"
        ),
      },
    ],
    unresolvedThreads: [],
    hadPreviousPassingCi: false,
    ownerGatePending: false,
  });

  const collector = createTelemetryCollector({ client });
  const events = await collector.collectCycle({
    targets: [
      { owner: "acme", repo: "alpha" },
      { owner: "acme", repo: "beta" },
    ],
    snapshots: [
      {
        owner: "acme",
        repo: "alpha",
        observedAt: "2026-12-05T12:00:00Z",
        prs: [makePr(42, true), makePr(43, true)],
      },
      {
        owner: "acme",
        repo: "beta",
        observedAt: "2026-12-05T12:00:00Z",
        prs: [makePr(42, true)],
      },
    ],
    observedAt: "2026-12-05T12:00:00Z",
  });

  const ciHolds = events.filter((e) => e.kind === "pr-ci-hold");
  assert.equal(ciHolds.length, 3);
  const alpha42 = ciHolds.filter(
    (e) => e.repository === "acme/alpha" && e.prNumber === 42,
  );
  const alpha43 = ciHolds.filter(
    (e) => e.repository === "acme/alpha" && e.prNumber === 43,
  );
  const beta42 = ciHolds.filter(
    (e) => e.repository === "acme/beta" && e.prNumber === 42,
  );
  assert.equal(alpha42.length, 1);
  assert.equal(alpha42[0]?.holdCount, 2);
  assert.equal(alpha43.length, 1);
  assert.equal(alpha43[0]?.holdCount, 1);
  assert.equal(beta42.length, 1);
  assert.equal(beta42[0]?.holdCount, 1);
});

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
    entityKind: "pr",
    entityId: 55,
    stage: "pr-pipeline",
    runId: 4001,
    runAttempt: 1,
  });
  const zeroNs = String(
    BigInt(Date.parse("2026-12-06T11:02:00Z")) * 1_000_000n,
  );
  const zeroSpan = buildOtlpSpanRecord({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    name: "factory.pr-pipeline.pr-pipeline",
    startTimeUnixNano: zeroNs,
    endTimeUnixNano: zeroNs,
    status: "ok",
    attributes: buildFactorySpanAttributes({
      pipelineName: "factory-pr-pipeline",
      taskName: "publish-pipeline-verdict",
      runId: 4001,
      taskResult: "success",
      stage: "pr-pipeline",
      entityKind: "pr",
      entityId: 55,
    }),
  });
  const zeroOutcome = buildLaneOutcomeEvent({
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
      method: 8,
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
                name: "factory-telemetry-pr-pipeline-55-1",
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
      if (target.includes("/actions/runs?")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 4001,
                path: ".github/workflows/factory-pr-pipeline.yml",
                status: "completed",
                conclusion: "success",
                created_at: "2026-12-06T11:00:00Z",
                run_started_at: "2026-12-06T11:00:30Z",
                updated_at: "2026-12-06T11:02:00Z",
                pull_requests: [{ number: 55 }],
              },
              {
                id: 4002,
                path: ".github/workflows/factory-pr-pipeline.yml",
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

test("extractMainBranchCiEvents and computeMainRedDurationMs evaluate 0-failure, <15m red, >=15m red, ongoing red, and no-runs states", () => {
  const observedAt = "2026-12-06T12:00:00Z";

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
        path: ".github/workflows/factory-sweep.yml",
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

  const greenEvents = extractMainBranchCiEvents(
    [
      {
        id: 10,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-12-06T10:00:00Z",
      },
      {
        id: 11,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-11-20T10:00:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(computeMainRedDurationMs(greenEvents, observedAt), 0);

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

  const ongoingRedEvents = extractMainBranchCiEvents(
    [
      {
        id: 40,
        path: ".github/workflows/ci.yml",
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T11:45:00Z",
      },
    ],
    "acme/app",
    "main",
    observedAt,
  );
  assert.equal(computeMainRedDurationMs(ongoingRedEvents, observedAt), 900_000);
});
