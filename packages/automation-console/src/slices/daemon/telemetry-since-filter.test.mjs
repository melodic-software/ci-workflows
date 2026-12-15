import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { computeKpiRollup } from "../../shared/kpi-rollup.ts";
import {
  createGitHubEtagClient,
  createTelemetryCollector,
  parseSinceCutoff,
} from "./index.mjs";

/**
 * @param {string} name
 * @param {string} content
 */
function buildZip(name, content) {
  const nameBuf = Buffer.from(name, "utf8");
  const rawBuf = Buffer.from(content, "utf8");
  const compBuf = deflateRawSync(rawBuf);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compBuf.length, 18);
  local.writeUInt32LE(rawBuf.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compBuf.length, 20);
  central.writeUInt32LE(rawBuf.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const offset = local.length + nameBuf.length + compBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(
    Buffer.concat([local, nameBuf, compBuf, central, nameBuf, eocd]),
  );
}

test("parseSinceCutoff normalizes valid ISO timestamps and rejects invalid input", () => {
  assert.equal(parseSinceCutoff(undefined), null);
  assert.equal(parseSinceCutoff("   "), null);
  const parsed = parseSinceCutoff("2026-12-05T10:00:00Z");
  assert.equal(parsed?.iso, "2026-12-05T10:00:00.000Z");
  assert.equal(parsed?.ms, Date.parse("2026-12-05T10:00:00Z"));
  assert.throws(() => parseSinceCutoff("not-a-timestamp"), RangeError);
});

test("createTelemetryCollector applies since cutover filter to workflow runs, artifacts, merged PRs, and file events", async () => {
  const cutover = "2026-12-05T10:00:00Z";
  /** @type {string[]} */
  const requestedUrls = [];
  /** @type {number[]} */
  const downloadedArtifactIds = [];

  const postCutoverZip = buildZip(
    "telemetry.jsonl",
    `${JSON.stringify({
      kind: "lane-outcome",
      lane: "work-implementation",
      stage: "work",
      outcome: "success",
      runId: 2002,
      durationMs: 45_000,
      usage: { input: 5000, output: 1000, cacheRead: 2000 },
      costUsd: 0.04,
      recordedAt: "2026-12-05T11:01:00Z",
    })}\n`,
  );

  const client = createGitHubEtagClient({
    token: "ghs_since_filter_test",
    fetchImpl: async (url) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.includes("/actions/runs?") || target.includes("/runs?")) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 1001,
                path: ".github/workflows/triage-work-item.yml",
                status: "completed",
                conclusion: "failure",
                run_started_at: "2026-12-04T09:00:00Z",
                updated_at: "2026-12-04T09:05:00Z",
              },
              {
                id: 2002,
                path: ".github/workflows/implement-work-item.yml",
                status: "completed",
                conclusion: "success",
                run_started_at: "2026-12-05T11:00:00Z",
                updated_at: "2026-12-05T11:01:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/artifacts?")) {
        return new Response(
          JSON.stringify({
            artifacts: [
              {
                id: 801,
                name: "automation-telemetry-legacy-1001-1",
                expired: false,
                created_at: "2026-12-04T09:05:00Z",
              },
              {
                id: 802,
                name: "automation-telemetry-work-2002-1",
                expired: false,
                created_at: "2026-12-05T11:01:00Z",
                workflow_run: { id: 2002 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/actions/artifacts/802/zip")) {
        downloadedArtifactIds.push(802);
        return new Response(Buffer.from(postCutoverZip), { status: 200 });
      }
      if (target.endsWith("/actions/artifacts/801/zip")) {
        downloadedArtifactIds.push(801);
        return new Response(Buffer.from(postCutoverZip), { status: 200 });
      }
      if (target.includes("/pulls?state=closed")) {
        return new Response(
          JSON.stringify([
            {
              number: 10,
              title: "Revert: legacy PR",
              created_at: "2026-12-04T08:00:00Z",
              merged_at: "2026-12-04T08:30:00Z",
              head: { ref: "fix/old" },
              user: { type: "User" },
            },
            {
              number: 20,
              title: "feat: post-cutover PR",
              created_at: "2026-12-05T10:30:00Z",
              merged_at: "2026-12-05T11:00:00Z",
              head: { ref: "automation/issue-20" },
              user: { type: "Bot" },
            },
          ]),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    },
  });

  const collector = createTelemetryCollector({ client, since: cutover });
  const events = await collector.collectCycle({
    targets: [{ owner: "acme", repo: "app" }],
    snapshots: [],
    fileEvents: [
      {
        kind: "perf-check",
        durationMs: 999_999,
        recordedAt: "2026-12-04T01:00:00Z",
      },
      {
        kind: "perf-check",
        durationMs: 12_000,
        recordedAt: "2026-12-05T10:15:00Z",
      },
    ],
    observedAt: "2026-12-05T12:00:00Z",
  });

  const runsUrls = requestedUrls.filter((u) =>
    u.includes("/actions/runs?per_page="),
  );
  assert.equal(runsUrls.length, 1);
  assert.match(
    runsUrls[0] ?? "",
    /created=%3E%3D2026-12-05T10%3A00%3A00\.000Z/u,
    "workflow runs query must include GitHub created>= cutover filter",
  );
  const mainRunsUrls = requestedUrls.filter((u) =>
    u.includes("/actions/workflows/pr-require-checks.yml/runs?branch="),
  );
  assert.equal(mainRunsUrls.length, 1);
  assert.match(
    mainRunsUrls[0] ?? "",
    /branch=main&status=completed&per_page=100/u,
    "main-branch 7d coverage query must target completed runs on default branch",
  );
  assert.deepEqual(
    downloadedArtifactIds,
    [802],
    "pre-cutover artifact 801 must be skipped before ZIP download",
  );

  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-05T12:00:00Z",
  });
  assert.equal(rollup.workflowSkipRepeat.totalRuns, 1);
  assert.equal(rollup.autonomousMerge.totalMerges, 1);
  assert.equal(rollup.autonomousMerge.autonomousMerges, 1);
  assert.equal(rollup.postMergeRevert.revertedMerges, 0);
  assert.equal(rollup.tokenUsage.totalInputTokens, 5000);
  assert.equal(rollup.perfBudget.maxDurationMs, 45_000);
});
