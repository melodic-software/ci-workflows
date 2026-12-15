import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { computeKpiRollup } from "../../shared/kpi-rollup.ts";
import { summarizeLifecycleStages } from "../dashboard/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { createGitHubEtagClient, createTelemetryCollector } from "./index.mjs";

const SHA = "f".repeat(40);

/**
 * Build a minimal valid ZIP archive for telemetry artifact download tests.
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
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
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

test("createTelemetryCollector parallelizes repos and artifact downloads (cap 20 per repo) and covers dedicated intake/dossier runs with 404 resilience", async () => {
  const sampleZip = buildTestZip([
    {
      name: "telemetry.jsonl",
      content: '{"kind":"perf-check","durationMs":1200}\n',
    },
  ]);

  let repoInFlight = 0;
  let maxRepoInFlight = 0;
  let zipInFlight = 0;
  let maxZipInFlight = 0;
  /** @type {number[]} */
  const downloadedArtifactIds = [];
  /** @type {string[]} */
  const workflowStageCalls = [];
  /** @type {{ repository: string; message: string }[]} */
  const warnings = [];

  const manyArtifacts = Array.from({ length: 26 }, (_, idx) => ({
    id: 9000 + idx,
    name: `automation-telemetry-work-${idx}-1`,
    expired: false,
    workflow_run: { id: 8000 + idx },
  }));

  const client = createGitHubEtagClient({
    token: "ghs_parallel_stage_token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      const headers = /** @type {Record<string, string>} */ (
        init?.headers ?? {}
      );

      if (target.includes("/actions/artifacts?")) {
        repoInFlight += 1;
        if (repoInFlight > maxRepoInFlight) maxRepoInFlight = repoInFlight;
        await new Promise((r) => setTimeout(r, 20));
        repoInFlight -= 1;
        if (target.includes("/repos/acme/busy/")) {
          if (headers["if-none-match"] === '"busy-arts"') {
            return new Response(null, {
              status: 304,
              headers: { etag: '"busy-arts"' },
            });
          }
          return new Response(JSON.stringify({ artifacts: manyArtifacts }), {
            status: 200,
            headers: { etag: '"busy-arts"' },
          });
        }
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }

      const zipMatch = /\/actions\/artifacts\/(\d+)\/zip$/u.exec(target);
      if (zipMatch?.[1]) {
        const artId = Number(zipMatch[1]);
        downloadedArtifactIds.push(artId);
        zipInFlight += 1;
        if (zipInFlight > maxZipInFlight) maxZipInFlight = zipInFlight;
        await new Promise((r) => setTimeout(r, 15));
        zipInFlight -= 1;
        return new Response(Buffer.from(sampleZip), { status: 200 });
      }

      if (target.includes("/actions/workflows/triage-work-item.yml/runs?")) {
        workflowStageCalls.push(target);
        if (target.includes("/repos/acme/no-stage-wf/")) {
          return new Response("Not Found", { status: 404 });
        }
        if (headers["if-none-match"] === '"intake-v1"') {
          return new Response(null, {
            status: 304,
            headers: { etag: '"intake-v1"' },
          });
        }
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 5001,
                path: ".github/workflows/triage-work-item.yml",
                status: "completed",
                conclusion: "success",
                run_started_at: "2026-12-05T09:00:00Z",
                updated_at: "2026-12-05T09:00:25Z",
                display_title: "Triage #88",
              },
              {
                id: 5099,
                path: ".github/workflows/review-pull-request.yml",
                status: "completed",
                conclusion: "success",
                run_started_at: "2026-12-05T11:00:00Z",
                updated_at: "2026-12-05T11:01:00Z",
                pull_requests: [{ number: 12 }],
              },
            ],
          }),
          { status: 200, headers: { etag: '"intake-v1"' } },
        );
      }

      if (target.includes("/actions/workflows/explore.yml/runs?")) {
        workflowStageCalls.push(target);
        if (target.includes("/repos/acme/no-stage-wf/")) {
          return new Response("Not Found", { status: 404 });
        }
        if (headers["if-none-match"] === '"dossier-v1"') {
          return new Response(null, {
            status: 304,
            headers: { etag: '"dossier-v1"' },
          });
        }
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 5002,
                path: ".github/workflows/explore.yml",
                status: "completed",
                conclusion: "success",
                run_started_at: "2026-12-05T09:10:00Z",
                updated_at: "2026-12-05T09:11:00Z",
                display_title: "Dossier #88",
              },
            ],
          }),
          { status: 200, headers: { etag: '"dossier-v1"' } },
        );
      }

      if (target.includes("/actions/workflows/research.yml/runs?")) {
        return new Response("Not Found", { status: 404 });
      }

      if (target.includes("/actions/runs?per_page=50")) {
        if (target.includes("/repos/acme/busy/")) {
          return new Response(
            JSON.stringify({
              workflow_runs: [
                {
                  id: 5099,
                  path: ".github/workflows/review-pull-request.yml",
                  status: "completed",
                  conclusion: "success",
                  run_started_at: "2026-12-05T11:00:00Z",
                  updated_at: "2026-12-05T11:01:00Z",
                  pull_requests: [{ number: 12 }],
                },
                {
                  id: 5100,
                  path: ".github/workflows/implement-work-item.yml",
                  status: "completed",
                  conclusion: "success",
                  run_started_at: "2026-12-05T10:30:00Z",
                  updated_at: "2026-12-05T10:32:00Z",
                  pull_requests: [{ number: 12 }],
                },
                {
                  id: 5101,
                  path: ".github/workflows/unblock-pull-request.yml",
                  status: "completed",
                  conclusion: "success",
                  run_started_at: "2026-12-05T11:05:00Z",
                  updated_at: "2026-12-05T11:06:00Z",
                  pull_requests: [{ number: 12 }],
                },
                {
                  id: 5102,
                  path: ".github/workflows/merge-pull-request.yml",
                  status: "completed",
                  conclusion: "success",
                  run_started_at: "2026-12-05T11:10:00Z",
                  updated_at: "2026-12-05T11:11:00Z",
                  pull_requests: [{ number: 12 }],
                },
                {
                  id: 5103,
                  path: ".github/workflows/admit-work-items.yml",
                  status: "completed",
                  conclusion: "success",
                  run_started_at: "2026-12-05T11:15:00Z",
                  updated_at: "2026-12-05T11:16:00Z",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }

      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const busyConvention = {
    repository: "acme/busy",
    hasAutomationConfig: true,
    configValid: true,
    configError: null,
    enabledStages: ["intake", "dossier", "work", "code-review"],
    disabledStages: [],
    conwipEnabled: true,
    conwipLowWater: 2,
    conwipHighWater: 5,
    defaultAdapter: "claude",
    configuredReviewers: [],
    executionMode: "parallel",
    runnerDefault: "ubuntu-24.04",
  };

  const targets = [
    { owner: "acme", repo: "busy" },
    { owner: "acme", repo: "no-stage-wf" },
    { owner: "acme", repo: "quiet-1" },
    { owner: "acme", repo: "quiet-2" },
    { owner: "acme", repo: "quiet-3" },
    { owner: "acme", repo: "quiet-4" },
  ];

  const snapshots = [
    {
      owner: "acme",
      repo: "busy",
      observedAt: "2026-12-05T12:00:00Z",
      prs: [],
      convention: busyConvention,
    },
    {
      owner: "acme",
      repo: "no-stage-wf",
      observedAt: "2026-12-05T12:00:00Z",
      prs: [
        {
          number: 7,
          headSha: SHA,
          baseRef: "main",
          state: /** @type {"OPEN"} */ ("OPEN"),
          isDraft: false,
          mergeable: /** @type {"MERGEABLE"} */ ("MERGEABLE"),
          reviewDecision: /** @type {"APPROVED"} */ ("APPROVED"),
          checks: [],
          unresolvedThreads: [],
          hadPreviousPassingCi: false,
          ownerGatePending: false,
        },
      ],
    },
  ];

  const collector = createTelemetryCollector({
    client,
    maxColdArtifactsPerRepo: 20,
    onWarning: (repository, message) => warnings.push({ repository, message }),
  });

  const events1 = await collector.collectCycle({
    targets,
    snapshots,
    observedAt: "2026-12-05T12:00:00Z",
  });

  assert.equal(
    warnings.length,
    0,
    "404 on missing stage workflow must not warn",
  );
  assert.ok(
    maxRepoInFlight > 1 && maxRepoInFlight <= 4,
    `expected per-repo telemetry concurrency in (1..4], got ${maxRepoInFlight}`,
  );
  assert.ok(
    maxZipInFlight > 1 && maxZipInFlight <= 4,
    `expected artifact ZIP concurrency in (1..4], got ${maxZipInFlight}`,
  );
  assert.equal(
    downloadedArtifactIds.length,
    20,
    "cold-start artifact downloads must cap at newest 20 telemetry artifacts per repo",
  );
  assert.equal(downloadedArtifactIds[0], 9000);
  assert.equal(downloadedArtifactIds.includes(9020), false);

  const busyWorkflowRuns = events1.filter(
    (e) => e.kind === "workflow-run" && e.repository === "acme/busy",
  );
  assert.equal(
    busyWorkflowRuns.filter((e) => e.runId === 5099).length,
    1,
    "duplicate run.id across general and dedicated workflow endpoints must be deduped",
  );
  assert.equal(
    busyWorkflowRuns.filter((e) => e.stage === "intake").length,
    1,
    "dedicated triage-work-item.yml runs must populate intake stage",
  );
  assert.equal(
    busyWorkflowRuns.filter((e) => e.stage === "dossier").length,
    1,
    "dedicated explore.yml runs must populate dossier stage",
  );
  assert.ok(
    workflowStageCalls.some((u) =>
      u.includes(
        "/repos/acme/busy/actions/workflows/triage-work-item.yml/runs?per_page=10",
      ),
    ),
  );
  assert.ok(
    workflowStageCalls.some((u) =>
      u.includes(
        "/repos/acme/busy/actions/workflows/explore.yml/runs?per_page=10",
      ),
    ),
  );

  const traces = queryTraces(events1, { observedAt: "2026-12-05T12:00:00Z" });
  const status = computeFleetStatus(snapshots, {
    observedAt: "2026-12-05T12:00:00Z",
  });
  const rollup = computeKpiRollup(events1, {
    generatedAt: "2026-12-05T12:00:00Z",
  });
  const stages = summarizeLifecycleStages(traces, status, rollup, [
    busyConvention,
  ]);
  assert.equal(stages.length, 7);
  for (const stage of stages) {
    assert.ok(
      stage.spanCount >= 1,
      `expected populated span count for stage ${stage.id}`,
    );
  }

  const hitsBeforeCycle2 = client.getBudgetState().notModifiedHits;
  await collector.collectCycle({
    targets,
    snapshots,
    observedAt: "2026-12-05T12:01:00Z",
  });
  assert.equal(
    downloadedArtifactIds.length,
    20,
    "cycle 2 must perform zero additional artifact ZIP downloads",
  );
  assert.ok(
    client.getBudgetState().notModifiedHits >= hitsBeforeCycle2 + 3,
    "cycle 2 must get ETag 304 hits on artifacts and dedicated intake/dossier endpoints",
  );
});
