"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { now, repoContext, silentCore } = require("./automation-maintenance-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

test("telemetry:collect-runs excludes skipped unblock runs from rework and enriches AI runs via per-run OTel artifacts", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("telemetry-otel-enrich-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");

  const lifecycleEventA = JSON.stringify({
    schemaVersion: 1,
    eventId: "evt-code-review-1",
    eventType: "stage.completed",
    timestamp: "2026-12-13T10:02:00Z",
    stage: "code-review",
    status: "completed",
    dispatchMetadata: {
      costUsd: 0.42,
      usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000 },
    },
  });
  const lifecycleEventB = JSON.stringify({
    schemaVersion: 1,
    eventId: "evt-sec-review-1",
    eventType: "stage.completed",
    timestamp: "2026-12-13T10:03:00Z",
    stage: "security-review",
    status: "completed",
    dispatchMetadata: {
      costUsd: 0.58,
      usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 4000 },
    },
  });
  const spanOnlyRecord = JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                attributes: [
                  { key: "automation.cost_usd", value: { doubleValue: 0.25 } },
                  { key: "gen_ai.usage.input_tokens", value: { intValue: "500" } },
                  { key: "gen_ai.usage.output_tokens", value: { intValue: "150" } },
                  { key: "gen_ai.usage.cache_read_input_tokens", value: { intValue: "2000" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  const spoofedOversizedStoredZip = zipOf("lifecycle-event.v1.jsonl", "x".repeat(260 * 1024), 0);
  const cdOffset = spoofedOversizedStoredZip.readUInt32LE(spoofedOversizedStoredZip.length - 6);
  spoofedOversizedStoredZip.writeUInt32LE(0, cdOffset + 24);
  const { extractZipJsonlEntries } = await import("./automation-telemetry-otel.mjs");
  assert.deepEqual(extractZipJsonlEntries(spoofedOversizedStoredZip), []);

  const artifactsByRun = new Map([
    [
      203,
      [
        { id: 901, name: "automation-otel-code-review-p01-1", expired: false },
        { id: 901, name: "automation-otel-code-review-p01-1", expired: false },
        { id: 902, name: "automation-otel-security-review-p01-1", expired: false },
        { id: 906, name: "automation-otel-review-42-203-1", expired: false },
      ],
    ],
    [202, [{ id: 903, name: "automation-otel-pull-request-unblocking-p01-1", expired: false }]],
    [206, [{ id: 905, name: "automation-otel-download-error-1", expired: false }]],
    [204, [{ id: 907, name: "automation-otel-code-review-fork-1", expired: false }]],
  ]);
  const artifactDataById = new Map([
    [901, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventA}\n${lifecycleEventA}\n`, 8)],
    [902, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventB}\n`, 0)],
    [903, zipOf("telemetry.jsonl", `${spanOnlyRecord}\n`, 8)],
    [906, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventA}\n`, 0)],
    [907, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventA}\n`, 0)],
  ]);
  const listedRunIds = [];
  const downloadedIds = [];
  const infos = [];

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 201,
                  path: ".github/workflows/on-pull-request-unblock.yml",
                  head_branch: "feat/no-op",
                  head_sha: "aaaa1111",
                  event: "workflow_run",
                  status: "completed",
                  conclusion: "skipped",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T09:50:00Z",
                  updated_at: "2026-12-13T09:50:05Z",
                },
                {
                  id: 202,
                  path: ".github/workflows/on-pull-request-unblock.yml",
                  head_branch: "feat/real-fix",
                  head_sha: "bbbb2222",
                  event: "workflow_run",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T09:55:00Z",
                  updated_at: "2026-12-13T09:58:00Z",
                },
                {
                  id: 203,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/real-fix",
                  head_sha: "bbbb2222",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:04:00Z",
                },
                {
                  id: 204,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/fork-spoof",
                  head_sha: "cccc3333",
                  event: "pull_request",
                  head_repository: { full_name: "outsider/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:05:00Z",
                  updated_at: "2026-12-13T10:06:00Z",
                },
                {
                  id: 205,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/missing-head-repo",
                  head_sha: "dddd4444",
                  event: "pull_request",
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:07:00Z",
                  updated_at: "2026-12-13T10:08:00Z",
                },
                {
                  id: 206,
                  path: ".github/workflows/on-pull-request-unblock.yml",
                  head_branch: "feat/partial-dl-fail",
                  head_sha: "eeee5555",
                  event: "workflow_run",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:09:00Z",
                  updated_at: "2026-12-13T10:10:00Z",
                },
              ],
            },
          }),
          listWorkflowRunArtifacts: async ({ run_id }) => {
            listedRunIds.push(run_id);
            const list = artifactsByRun.get(run_id) || [];
            return { data: { total_count: list.length, artifacts: list } };
          },
          downloadArtifact: async ({ artifact_id }) => {
            downloadedIds.push(artifact_id);
            if (artifact_id === 905) throw new Error("artifact temporarily unavailable");
            return { data: artifactDataById.get(artifact_id) };
          },
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 99 }),
    core: { setOutput: () => {}, info: (msg) => infos.push(msg) },
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const skippedUnblock = doc.samples.find((s) => s.runId === "201");
  const realUnblock = doc.samples.find((s) => s.runId === "202");
  const reviewRun = doc.samples.find((s) => s.runId === "203");
  const forkRun = doc.samples.find((s) => s.runId === "204");
  const missingHeadRepoRun = doc.samples.find((s) => s.runId === "205");
  const failedDownloadRun = doc.samples.find((s) => s.runId === "206");

  assert.equal(skippedUnblock.status, "skip");
  assert.equal("unblockAttempt" in skippedUnblock, false);

  assert.equal(realUnblock.unblockAttempt, true);
  assert.equal(realUnblock.costUsd, 0.25);
  assert.equal(realUnblock.inputTokens, 500);
  assert.equal(realUnblock.outputTokens, 150);
  assert.equal(realUnblock.cacheReadTokens, 2000);

  assert.equal(reviewRun.costUsd, 1);
  assert.equal(reviewRun.inputTokens, 2000);
  assert.equal(reviewRun.outputTokens, 500);
  assert.equal(reviewRun.cacheReadTokens, 12000);

  assert.equal(forkRun.costUsd, 0);
  assert.equal(missingHeadRepoRun.costUsd, 0);
  assert.equal(failedDownloadRun.costUsd, 0);
  assert.equal(listedRunIds.includes(204), false, "never lists artifacts for fork runs");
  assert.equal(listedRunIds.includes(205), false, "never lists artifacts without head_repository");
  assert.equal(downloadedIds.includes(906), false, "skips verdict-only automation-otel-review-*");
  assert.equal(
    downloadedIds.filter((id) => id === 901).length,
    1,
    "deduplicates repeated artifact IDs",
  );
  assert.deepEqual(doc.otelEnrichment, {
    eligibleRuns: 3,
    enrichedRuns: 2,
    expiredOrMissingRuns: 0,
    unlistedRuns: 0,
    partialOrFailedRuns: 1,
    listingError: false,
    downloadedArtifacts: 3,
    capHit: false,
  });
  assert.ok(
    infos.some((m) =>
      /OTel enrichment covered 2\/3 eligible AI run\(s\) \(3 artifact\(s\), expiredOrMissing=0, unlisted=0, partialOrFailed=1, capHit=false, listingError=false\)/u.test(
        m,
      ),
    ),
  );
});

test("telemetry:collect-runs sums >20 OTel artifacts for a partitioned run without truncating and counts expired runs", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("telemetry-otel-partitioned-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  const legZip = zipOf(
    "lifecycle-event.v1.jsonl",
    `${JSON.stringify({
      schemaVersion: 1,
      eventType: "stage.completed",
      stage: "code-review",
      status: "completed",
      dispatchMetadata: {
        costUsd: 0.1,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500 },
      },
    })}\n`,
    0,
  );
  const partitionedArtifacts = Array.from({ length: 25 }, (_, i) => ({
    id: 1000 + i,
    name: `automation-otel-code-review-p${String(i + 1).padStart(2, "0")}-1`,
    expired: false,
  }));
  const infos = [];

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 300,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/old-expired",
                  head_sha: "aaaa0000",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-03T10:00:00Z",
                  updated_at: "2026-12-03T10:04:00Z",
                },
                {
                  id: 301,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/large-pr",
                  head_sha: "bbbb0000",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:04:00Z",
                },
              ],
            },
          }),
          listWorkflowRunArtifacts: async ({ run_id }) =>
            run_id === 301
              ? { data: { total_count: 25, artifacts: partitionedArtifacts } }
              : {
                  data: {
                    total_count: 1,
                    artifacts: [
                      { id: 999, name: "automation-otel-code-review-p01-1", expired: true },
                    ],
                  },
                },
          downloadArtifact: async () => ({ data: legZip }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 100 }),
    core: { setOutput: () => {}, info: (msg) => infos.push(msg) },
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const largeRun = doc.samples.find((s) => s.runId === "301");
  assert.equal(largeRun.costUsd, 2.5);
  assert.equal(largeRun.inputTokens, 2500);
  assert.equal(largeRun.outputTokens, 500);
  assert.equal(largeRun.cacheReadTokens, 12500);
  assert.deepEqual(doc.otelEnrichment, {
    eligibleRuns: 2,
    enrichedRuns: 1,
    expiredOrMissingRuns: 1,
    unlistedRuns: 0,
    partialOrFailedRuns: 0,
    listingError: false,
    downloadedArtifacts: 25,
    capHit: false,
  });
  assert.ok(
    infos.some((m) => /expiredOrMissing=1, unlisted=0, partialOrFailed=0, capHit=false/u.test(m)),
  );
});

test("telemetry:collect-runs skips paginated >100-artifact runs and listing errors cleanly without partial totals", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("telemetry-otel-capped-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  const legZip = zipOf(
    "lifecycle-event.v1.jsonl",
    `${JSON.stringify({
      schemaVersion: 1,
      eventType: "stage.completed",
      stage: "code-review",
      status: "completed",
      dispatchMetadata: {
        costUsd: 0.5,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500 },
      },
    })}\n`,
    0,
  );

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 401,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/paginated-over-100",
                  head_sha: "aaaa1111",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:02:00Z",
                },
                {
                  id: 402,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/list-error",
                  head_sha: "bbbb2222",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:05:00Z",
                  updated_at: "2026-12-13T10:07:00Z",
                },
                {
                  id: 403,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/complete",
                  head_sha: "cccc3333",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:08:00Z",
                  updated_at: "2026-12-13T10:11:00Z",
                },
              ],
            },
          }),
          listWorkflowRunArtifacts: async ({ run_id }) => {
            if (run_id === 401) {
              return {
                data: {
                  total_count: 105,
                  artifacts: [
                    { id: 2001, name: "automation-otel-code-review-p01-1", expired: false },
                  ],
                },
              };
            }
            if (run_id === 402) {
              throw new Error("transient API outage");
            }
            return {
              data: {
                total_count: 1,
                artifacts: [
                  { id: 2002, name: "automation-otel-code-review-p01-1", expired: false },
                ],
              },
            };
          },
          downloadArtifact: async () => ({ data: legZip }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 101 }),
    core: silentCore,
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  assert.equal(doc.samples.find((s) => s.runId === "401").costUsd, 0);
  assert.equal(doc.samples.find((s) => s.runId === "402").costUsd, 0);
  assert.equal(doc.samples.find((s) => s.runId === "403").costUsd, 0.5);
  assert.deepEqual(doc.otelEnrichment, {
    eligibleRuns: 3,
    enrichedRuns: 1,
    expiredOrMissingRuns: 0,
    unlistedRuns: 2,
    partialOrFailedRuns: 0,
    listingError: true,
    downloadedArtifacts: 1,
    capHit: true,
  });
});

test("telemetry:collect-runs rejects partial expired, oversized, and corrupt OTel archives as partialOrFailedRuns", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("telemetry-otel-partial-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  const legZip = zipOf(
    "lifecycle-event.v1.jsonl",
    `${JSON.stringify({
      schemaVersion: 1,
      eventType: "stage.completed",
      stage: "code-review",
      status: "completed",
      dispatchMetadata: {
        costUsd: 0.4,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500 },
      },
    })}\n`,
    0,
  );
  const corruptArchive = Buffer.from("not-valid-jsonl-content", "utf8");

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 501,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/mixed-expired",
                  head_sha: "aaaa1111",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:02:00Z",
                },
                {
                  id: 502,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/oversized",
                  head_sha: "bbbb2222",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:03:00Z",
                  updated_at: "2026-12-13T10:05:00Z",
                },
                {
                  id: 503,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/corrupt",
                  head_sha: "cccc3333",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:06:00Z",
                  updated_at: "2026-12-13T10:08:00Z",
                },
              ],
            },
          }),
          listWorkflowRunArtifacts: async ({ run_id }) => {
            if (run_id === 501) {
              return {
                data: {
                  total_count: 2,
                  artifacts: [
                    { id: 3001, name: "automation-otel-code-review-p01-1", expired: false },
                    { id: 3002, name: "automation-otel-security-review-p01-1", expired: true },
                  ],
                },
              };
            }
            if (run_id === 502) {
              return {
                data: {
                  total_count: 1,
                  artifacts: [
                    {
                      id: 3003,
                      name: "automation-otel-code-review-p01-1",
                      expired: false,
                      size_in_bytes: 6 * 1024 * 1024,
                    },
                  ],
                },
              };
            }
            return {
              data: {
                total_count: 1,
                artifacts: [
                  { id: 3004, name: "automation-otel-code-review-p01-1", expired: false },
                ],
              },
            };
          },
          downloadArtifact: async ({ artifact_id }) => ({
            data: artifact_id === 3004 ? corruptArchive : legZip,
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 102 }),
    core: silentCore,
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  assert.equal(doc.samples.find((s) => s.runId === "501").costUsd, 0);
  assert.equal(doc.samples.find((s) => s.runId === "502").costUsd, 0);
  assert.equal(doc.samples.find((s) => s.runId === "503").costUsd, 0);
  assert.deepEqual(doc.otelEnrichment, {
    eligibleRuns: 3,
    enrichedRuns: 0,
    expiredOrMissingRuns: 0,
    unlistedRuns: 0,
    partialOrFailedRuns: 3,
    listingError: false,
    downloadedArtifacts: 1,
    capHit: false,
  });
});

test("collectTelemetryRuns deduplicates harnessProblems across leg and publish artifacts without double counting", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("otel-dedupe-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  const legZip = zipOf(
    "lifecycle-event.v1.jsonl",
    `${JSON.stringify({
      schemaVersion: 1,
      eventId: "evt-leg-1",
      stage: "ad-hoc",
      status: "completed",
      dispatchMetadata: {
        costUsd: 0.2,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 },
        harnessProblems: ["tool timed out"],
        harnessProblemsCount: 1,
      },
    })}\n`,
    0,
  );
  const pubZip = zipOf(
    "lifecycle-event.v1.jsonl",
    `${JSON.stringify({
      schemaVersion: 1,
      eventId: "evt-pub-1",
      stage: "ad-hoc",
      status: "completed",
      dispatchMetadata: {
        costUsd: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        harnessProblems: ["tool timed out"],
        harnessProblemsCount: 1,
      },
    })}\n`,
    0,
  );

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 601,
                  path: ".github/workflows/ad-hoc-agent.yml",
                  head_branch: "main",
                  head_sha: "cccc0000",
                  event: "workflow_dispatch",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:04:00Z",
                },
              ],
            },
          }),
          listWorkflowRunArtifacts: async () => ({
            data: {
              total_count: 2,
              artifacts: [
                { id: 4001, name: "automation-otel-ad-hoc-p01-primary-1", expired: false },
                { id: 4002, name: "automation-otel-ad-hoc-601-1", expired: false },
              ],
            },
          }),
          downloadArtifact: async ({ artifact_id }) => ({
            data: artifact_id === 4001 ? legZip : pubZip,
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 103 }),
    core: silentCore,
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const sample = doc.samples.find((s) => s.runId === "601");
  assert.deepEqual(sample.harnessProblems, ["tool timed out"]);
  assert.equal(sample.harnessProblemsCount, 1);
});
