import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { computeKpiRollup } from "../../shared/kpi-rollup.ts";
import {
  AUTOMATION_LIFECYCLE_STAGES,
  resolveAiWorkflowCategory,
  summarizeLifecycleStages,
} from "../dashboard/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import {
  AI_WORKFLOW_MAP,
  createGitHubEtagClient,
  createTelemetryCollector,
  DEFAULT_MAX_ARTIFACT_PAGES,
  DEFAULT_MAX_COLD_ARTIFACTS_PER_REPO,
  loadArtifactDiskCache,
  MAX_ARTIFACT_CACHE_SIZE,
  mapWorkflowRunsToEvents,
  normalizeArtifactRecord,
  resolveDefaultArtifactCachePath,
  saveArtifactDiskCache,
} from "./index.mjs";

/**
 * Build a minimal valid ZIP archive containing UTF-8 files.
 * @param {readonly { readonly name: string; readonly content: string }[]} entries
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
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

test("createTelemetryCollector paginates /actions/artifacts?per_page=100 up to maxArtifactPages and stops early on expired/pre-cutoff pages", async () => {
  assert.equal(DEFAULT_MAX_ARTIFACT_PAGES, 10);
  assert.equal(DEFAULT_MAX_COLD_ARTIFACTS_PER_REPO, 200);
  assert.equal(MAX_ARTIFACT_CACHE_SIZE, 6000);

  const page2OtelZip = buildTestZip([
    {
      name: "otel.jsonl",
      content: `${JSON.stringify({
        kind: "lane-outcome",
        lane: "pr-run-plugin-evals",
        stage: "evals",
        outcome: "success",
        runId: 7701,
        credential: {
          role: "eval-primary",
          kind: "oauth",
          secret: "CLAUDE_EVAL_OAUTH_TOKEN",
        },
        tokenUsage: {
          inputTokens: 15_000,
          outputTokens: 4_000,
          cacheReadTokens: 8_000,
          cache_creation_input_tokens: 3_500,
          costUsd: 0.42,
        },
        models: ["claude-sonnet-4-6"],
        recordedAt: "2026-12-10T10:00:00Z",
      })}\n`,
    },
  ]);

  /** @type {string[]} */
  const artifactPagesRequested = [];

  const page1Artifacts = Array.from({ length: 100 }, (_, idx) => ({
    id: 10_000 + idx,
    name: `ci-build-log-${idx}`,
    expired: false,
    updated_at: "2026-12-10T11:00:00Z",
  }));
  const page2Artifacts = [
    {
      id: 20_001,
      name: "automation-otel-evals-7701",
      expired: false,
      updated_at: "2026-12-10T10:00:00Z",
      workflow_run: { id: 7701 },
    },
    ...Array.from({ length: 99 }, (_, idx) => ({
      id: 20_100 + idx,
      name: `ci-build-log-p2-${idx}`,
      expired: false,
      updated_at: "2026-12-10T09:30:00Z",
    })),
  ];
  const page3Artifacts = Array.from({ length: 100 }, (_, idx) => ({
    id: 30_000 + idx,
    name: `automation-otel-old-${idx}`,
    expired: true,
    updated_at: "2026-12-01T00:00:00Z",
  }));

  const client = createGitHubEtagClient({
    token: "ghs_paginated_artifacts_token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      const headers = /** @type {Record<string, string>} */ (
        init?.headers ?? {}
      );
      if (target.includes("/actions/artifacts?")) {
        artifactPagesRequested.push(target);
        const pageNum = Number(new URL(target).searchParams.get("page") ?? "1");
        const tag = `"arts-p${pageNum}"`;
        if (headers["if-none-match"] === tag) {
          return new Response(null, { status: 304, headers: { etag: tag } });
        }
        const payload =
          pageNum === 1
            ? page1Artifacts
            : pageNum === 2
              ? page2Artifacts
              : pageNum === 3
                ? page3Artifacts
                : [];
        return new Response(
          JSON.stringify({ total_count: 500, artifacts: payload }),
          { status: 200, headers: { etag: tag } },
        );
      }
      if (target.endsWith("/actions/artifacts/20001/zip")) {
        return new Response(Buffer.from(page2OtelZip), { status: 200 });
      }
      if (
        target.includes("/actions/runs") ||
        target.includes("/actions/workflows/")
      ) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const collector = createTelemetryCollector({ client });
  const events = await collector.collectCycle({
    targets: [{ owner: "acme", repo: "active" }],
    snapshots: [],
    observedAt: "2026-12-10T12:00:00Z",
  });

  assert.equal(
    artifactPagesRequested.length,
    3,
    "must paginate past page 1 to find page-2 automation-otel artifact and stop early on page-3 all-expired page",
  );
  assert.match(artifactPagesRequested[0] ?? "", /per_page=100&page=1/u);
  assert.match(artifactPagesRequested[1] ?? "", /per_page=100&page=2/u);
  assert.match(artifactPagesRequested[2] ?? "", /per_page=100&page=3/u);

  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-10T12:00:00Z",
  });
  assert.equal(rollup.tokenUsage.totalInputTokens, 15_000);
  assert.equal(rollup.tokenUsage.totalOutputTokens, 4_000);
  assert.equal(rollup.tokenUsage.totalCacheReadTokens, 8_000);
  assert.equal(rollup.tokenUsage.totalCacheCreationTokens, 3_500);
  assert.equal(rollup.tokenUsage.totalCostUsd, 0.42);
  assert.equal(rollup.spendByCategory.evals.costUsd, 0.42);
  assert.equal(rollup.spendByCredential.CLAUDE_EVAL_OAUTH_TOKEN?.costUsd, 0.42);
  assert.equal(rollup.spendByModel["claude-sonnet-4-6"]?.costUsd, 0.42);
});

test("artifact disk cache persists across collector restarts, prunes expired/corrupt lines, respects XDG_STATE_HOME, and degrades gracefully", async () => {
  assert.equal(
    resolveDefaultArtifactCachePath({ XDG_STATE_HOME: "/tmp/custom-state" }),
    path.join(
      "/tmp/custom-state",
      "automation-console",
      "artifact-cache.jsonl",
    ),
  );

  const tempDir = mkdtempSync(path.join(tmpdir(), "fm-art-cache-"));
  const cacheFilePath = path.join(tempDir, "artifact-cache.jsonl");
  try {
    const now = Date.parse("2026-12-10T12:00:00Z");
    const otelZip = buildTestZip([
      {
        name: "telemetry.jsonl",
        content: `${JSON.stringify({
          kind: "lane-outcome",
          lane: "work-implementation",
          stage: "work",
          outcome: "failure",
          failureClass: "max-turns",
          stopReason: "error_max_turns",
          handoff: true,
          handoffReason: "quota-exhausted",
          credential: "CLAUDE_PRIMARY_KEY",
          turns: 40,
          maxTurns: 40,
          models: ["claude-opus-4-6"],
          runId: 8801,
          costUsd: 1.5,
          usage: {
            input: 20_000,
            output: 5_000,
            cacheRead: 10_000,
            cacheCreation: 4_000,
          },
          recordedAt: "2026-12-10T11:00:00Z",
        })}\n`,
      },
    ]);

    let zipDownloads = 0;
    const makeClient = (/** @type {boolean} */ includeArtifactInList) =>
      createGitHubEtagClient({
        token: "ghs_disk_cache_token",
        fetchImpl: async (url) => {
          const target = String(url);
          if (target.includes("/actions/artifacts?")) {
            return new Response(
              JSON.stringify({
                artifacts: includeArtifactInList
                  ? [
                      {
                        id: 40_001,
                        name: "automation-otel-work-8801",
                        expired: false,
                        updated_at: "2026-12-10T11:00:00Z",
                        workflow_run: { id: 8801 },
                      },
                    ]
                  : [],
              }),
              { status: 200 },
            );
          }
          if (target.endsWith("/actions/artifacts/40001/zip")) {
            zipDownloads += 1;
            return new Response(Buffer.from(otelZip), { status: 200 });
          }
          if (
            target.includes("/actions/runs") ||
            target.includes("/actions/workflows/")
          ) {
            return new Response(JSON.stringify({ workflow_runs: [] }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        },
      });

    const collector1 = createTelemetryCollector({
      client: makeClient(true),
      cacheFilePath,
      nowMs: () => now,
    });
    await collector1.collectCycle({
      targets: [{ owner: "acme", repo: "svc" }],
      snapshots: [],
      observedAt: "2026-12-10T12:00:00Z",
    });
    assert.equal(zipDownloads, 1);

    const existingRaw = readFileSync(cacheFilePath, "utf8");
    const expiredEntry = JSON.stringify({
      schemaVersion: 1,
      id: 39_999,
      repository: "acme/svc",
      cachedAtMs: now - 10 * 24 * 60 * 60 * 1000,
      records: [
        { kind: "lane-outcome", lane: "work-implementation", costUsd: 99 },
      ],
      spanRunIds: [],
      laneOutcomeRunIds: [],
    });
    writeFileSync(
      cacheFilePath,
      `${existingRaw}not-json-corrupt-line\n${expiredEntry}\n`,
      "utf8",
    );

    const collector2 = createTelemetryCollector({
      client: makeClient(false),
      cacheFilePath,
      nowMs: () => now + 60_000,
    });
    assert.equal(collector2.getArtifactCacheSize(), 1);
    const eventsAfterRestart = await collector2.collectCycle({
      targets: [{ owner: "acme", repo: "svc" }],
      snapshots: [],
      observedAt: "2026-12-10T12:01:00Z",
    });
    assert.equal(
      zipDownloads,
      1,
      "restart must hydrate cached artifact from disk with zero ZIP re-downloads",
    );
    const rollup = computeKpiRollup(eventsAfterRestart, {
      generatedAt: "2026-12-10T12:01:00Z",
    });
    assert.equal(rollup.tokenUsage.totalCacheCreationTokens, 4_000);
    assert.equal(rollup.wasteSummary.maxTurnsCount, 1);
    assert.equal(rollup.wasteSummary.maxTurnsCostUsd, 1.5);
    assert.equal(rollup.wasteSummary.fallbackHandoffCount, 1);
    assert.equal(rollup.wasteSummary.handoffReasons["quota-exhausted"], 1);

    const loaded = loadArtifactDiskCache({
      filePath: cacheFilePath,
      maxEntries: 1,
      nowMs: () => now,
    });
    assert.equal(loaded.length, 1);

    /** @type {string[]} */
    const warnings = [];
    const savedBad = saveArtifactDiskCache({
      filePath: path.join(cacheFilePath, "impossible-child.jsonl"),
      entries: loaded,
      nowMs: () => now,
      onWarning: (_repo, msg) => warnings.push(msg),
    });
    assert.equal(savedBad, false);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("normalizeArtifactRecord preserves new OTel fields, normalizes object credentials, and strips raw secrets", () => {
  const fromObjectCred = normalizeArtifactRecord({
    lane: "upstream-apply-changelog",
    stage: "maintenance",
    outcome: "failure",
    credential: {
      role: "maint-role",
      kind: "api-key",
      secret: "ANTHROPIC_MAINT_KEY",
    },
    tokenUsage: {
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 500,
      cacheCreationTokens: 300,
      costUsd: 0.11,
    },
    stop_reason: "error_max_turns",
    fallback_reason: "rate-limit",
    failure_class: "max-turns",
    handoff: true,
    handoff_reason: "quota-exhausted",
    turns: 25,
    max_turns: 25,
    model: "claude-sonnet-4-6",
  });

  assert.equal(fromObjectCred.kind, "lane-outcome");
  assert.equal(fromObjectCred.credential, "ANTHROPIC_MAINT_KEY");
  assert.equal(fromObjectCred.spendCategory, "maintenance");
  assert.deepEqual(fromObjectCred.usage, {
    input: 1000,
    output: 250,
    cacheRead: 500,
    cacheCreation: 300,
  });
  assert.equal(fromObjectCred.stopReason, "error_max_turns");
  assert.equal(fromObjectCred.fallbackReason, "rate-limit");
  assert.equal(fromObjectCred.failureClass, "max-turns");
  assert.equal(fromObjectCred.handoff, true);
  assert.equal(fromObjectCred.handoffReason, "quota-exhausted");
  assert.equal(fromObjectCred.turns, 25);
  assert.equal(fromObjectCred.maxTurns, 25);
  assert.deepEqual(fromObjectCred.models, ["claude-sonnet-4-6"]);

  const leakedSecret = normalizeArtifactRecord({
    kind: "lane-outcome",
    lane: "work-implementation",
    credential: "sk-ant-api03-super-secret-token-value",
  });
  assert.equal("credential" in leakedSecret, false);

  const roleFallback = normalizeArtifactRecord({
    kind: "lane-outcome",
    lane: "pr-run-plugin-evals",
    credential: { role: "eval-bot", secret: "ghp_rawSecretLeakValue12345" },
  });
  assert.equal(roleFallback.credential, "eval-bot");
  assert.equal(roleFallback.spendCategory, "evals");
});

test("evals and all scheduled AI maintenance workflows map into KPI breakdowns while keeping 7 core lifecycle stages intact", () => {
  /** @type {readonly (readonly [string, "evals" | "maintenance"])[]} */
  const expectedAiWorkflows = [
    ["pr-run-plugin-evals", "evals"],
    ["upstream-apply-changelog", "maintenance"],
    ["run-mutation-tests", "maintenance"],
    ["tidy-code", "maintenance"],
    ["scan-architecture", "maintenance"],
    ["measure-skill-edit", "maintenance"],
    ["file-demotion-issues", "maintenance"],
  ];

  for (const [stem, category] of expectedAiWorkflows) {
    assert.equal(AI_WORKFLOW_MAP[stem]?.category, category);
    assert.equal(resolveAiWorkflowCategory("", stem), category);
  }

  const runs = expectedAiWorkflows.map(([stem], idx) => ({
    id: 6000 + idx,
    path: `.github/workflows/${stem}.yml`,
    status: "completed",
    conclusion: "success",
    run_started_at: "2026-12-10T09:00:00Z",
    updated_at: "2026-12-10T09:01:00Z",
  }));
  const events = mapWorkflowRunsToEvents(
    runs,
    "acme/plugins",
    new Set(),
    new Set(),
    "2026-12-10T10:00:00Z",
  );

  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-10T10:00:00Z",
  });
  assert.equal(rollup.spendByCategory.evals.runs, 1);
  assert.equal(rollup.spendByCategory.maintenance.runs, 6);
  assert.equal(rollup.spendByLane.length, 7);

  const traces = queryTraces(events, { observedAt: "2026-12-10T10:00:00Z" });
  const status = computeFleetStatus([], { observedAt: "2026-12-10T10:00:00Z" });
  const stages = summarizeLifecycleStages(traces, status, rollup);
  assert.equal(stages.length, 7);
  assert.equal(AUTOMATION_LIFECYCLE_STAGES.length, 7);
  for (const stage of stages) {
    assert.equal(
      stage.spanCount,
      0,
      `auxiliary AI workflows must not pollute core stage ${stage.id}`,
    );
  }
});
