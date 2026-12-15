import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createGitHubEtagClient,
  createMonitorDaemon,
  createTelemetryCollector,
} from "./index.mjs";

function makeTrackableBody() {
  let cancelled = false;
  return {
    get cancelled() {
      return cancelled;
    },
    async cancel() {
      cancelled = true;
    },
  };
}

/**
 * @param {string} filename
 * @param {string} content
 */
function makeStoredZip(filename, content) {
  const nameBytes = Buffer.from(filename, "utf8");
  const dataBytes = Buffer.from(content, "utf8");
  const localHeader = Buffer.alloc(30 + nameBytes.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(dataBytes.length, 18);
  localHeader.writeUInt32LE(dataBytes.length, 22);
  localHeader.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(localHeader, 30);

  const centralDirOffset = localHeader.length + dataBytes.length;
  const centralHeader = Buffer.alloc(46 + nameBytes.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(dataBytes.length, 20);
  centralHeader.writeUInt32LE(dataBytes.length, 24);
  centralHeader.writeUInt16LE(nameBytes.length, 28);
  centralHeader.writeUInt32LE(0, 42);
  nameBytes.copy(centralHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);

  return new Uint8Array(
    Buffer.concat([localHeader, dataBytes, centralHeader, eocd]),
  );
}

test("GitHubEtagClient enforces maxEtagCacheBytes, skips oversized payloads, supports projection, and cancels unconsumed bodies", async () => {
  /** @type {{ kind: string; body: ReturnType<typeof makeTrackableBody> }[]} */
  const cancelledBodies = [];
  const bigBlob = "x".repeat(64 * 1024);

  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    const reqUrl = String(url);
    const headers = /** @type {Record<string, string>} */ (init?.headers ?? {});
    if (reqUrl.includes("/not-found")) {
      const body = makeTrackableBody();
      cancelledBodies.push({ kind: "404", body });
      return /** @type {Response} */ (
        /** @type {unknown} */ ({
          ok: false,
          status: 404,
          headers: new Headers(),
          body,
        })
      );
    }
    if (reqUrl.includes("/redirect-bin")) {
      const body = makeTrackableBody();
      cancelledBodies.push({ kind: "302", body });
      return /** @type {Response} */ (
        /** @type {unknown} */ ({
          ok: false,
          status: 302,
          headers: new Headers({ location: "https://objects.example/bin" }),
          body,
        })
      );
    }
    if (reqUrl === "https://objects.example/bin") {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    if (headers["if-none-match"] === '"etag-keep"') {
      const body = makeTrackableBody();
      cancelledBodies.push({ kind: "304", body });
      return /** @type {Response} */ (
        /** @type {unknown} */ ({
          ok: false,
          status: 304,
          headers: new Headers({ etag: '"etag-keep"' }),
          body,
        })
      );
    }
    if (reqUrl.includes("/huge")) {
      return new Response(JSON.stringify({ huge: "z".repeat(400 * 1024) }), {
        status: 200,
        headers: { etag: '"etag-huge"' },
      });
    }
    if (reqUrl.includes("/projected")) {
      return new Response(
        JSON.stringify({ id: 42, keep: "yes", bloatedBody: bigBlob }),
        {
          status: 200,
          headers: { etag: '"etag-keep"' },
        },
      );
    }
    return new Response(JSON.stringify({ url: reqUrl, blob: bigBlob }), {
      status: 200,
      headers: { etag: `"etag-${reqUrl}"` },
    });
  };

  const maxBytes = 256 * 1024;
  const client = createGitHubEtagClient({
    token: "tok",
    fetchImpl,
    maxEtagCacheEntries: 100,
    maxEtagCacheBytes: maxBytes,
  });

  assert.equal(
    typeof client.getEtagCacheBytes,
    "function",
    "client must expose getEtagCacheBytes()",
  );

  for (let i = 0; i < 20; i += 1) {
    await client.getJson(`/repos/acme/app/commits/sha-${i}/check-runs`);
  }
  assert.ok(
    (client.getEtagCacheBytes?.() ?? Number.POSITIVE_INFINITY) <= maxBytes,
    `ETag cache bytes (${client.getEtagCacheBytes?.()}) exceeded budget (${maxBytes})`,
  );
  assert.ok(
    (client.getEtagCacheSize?.() ?? 100) <= 4,
    `ETag cache entries (${client.getEtagCacheSize?.()}) should evict by byte budget`,
  );

  await client.getJson("/repos/acme/app/huge");
  assert.ok(
    (client.getEtagCacheBytes?.() ?? Number.POSITIVE_INFINITY) <= maxBytes,
    "oversized response must not exceed maxEtagCacheBytes",
  );

  const projected1 = await client.getJson("/repos/acme/app/projected", {
    project: (raw) => {
      const r = /** @type {Record<string, unknown>} */ (raw);
      return { id: r.id, keep: r.keep };
    },
  });
  assert.deepEqual(projected1.data, { id: 42, keep: "yes" });
  const bytesAfterProjected = client.getEtagCacheBytes?.() ?? 0;
  assert.ok(
    bytesAfterProjected <= maxBytes,
    "projected payload stays within budget",
  );
  const projected2 = await client.getJson("/repos/acme/app/projected", {
    project: (raw) => {
      const r = /** @type {Record<string, unknown>} */ (raw);
      return { id: r.id, keep: r.keep };
    },
  });
  assert.equal(projected2.fromCache, true);
  assert.deepEqual(projected2.data, { id: 42, keep: "yes" });

  await assert.rejects(() => client.getJson("/repos/acme/app/not-found"));
  const bin = await client.downloadBinary?.("/repos/acme/app/redirect-bin");
  assert.equal(bin?.byteLength, 3);

  assert.equal(cancelledBodies.length, 3);
  for (const item of cancelledBodies) {
    assert.equal(
      item.body.cancelled,
      true,
      `expected ${item.kind} response body to be cancelled`,
    );
  }
});

test("createTelemetryCollector actively evicts expired TTL entries and enforces maxArtifactCacheBytes", async () => {
  let clockMs = Date.parse("2026-12-10T00:00:00Z");
  let activeArtifacts = [
    {
      id: 1,
      name: "automation-telemetry-1",
      expired: false,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T00:00:00Z",
    },
    {
      id: 2,
      name: "automation-telemetry-2",
      expired: false,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T00:00:00Z",
    },
    {
      id: 3,
      name: "automation-telemetry-3",
      expired: false,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T00:00:00Z",
    },
  ];
  const pad = "a".repeat(20_000);
  const zipById = new Map(
    [1, 2, 3].map((id) => [
      id,
      makeStoredZip(
        "telemetry.jsonl",
        `${JSON.stringify({
          kind: "lane-outcome",
          lane: "code-review",
          stage: "agent-leg",
          outcome: "success",
          runId: id,
          recordedAt: "2026-12-10T00:00:00Z",
          note: pad,
        })}\n`,
      ),
    ]),
  );

  const client = createGitHubEtagClient({
    token: "tok",
    nowMs: () => clockMs,
    fetchImpl: async (url) => {
      const reqUrl = String(url);
      if (reqUrl.includes("/actions/artifacts?") && !reqUrl.endsWith("/zip")) {
        return new Response(
          JSON.stringify({
            total_count: activeArtifacts.length,
            artifacts: activeArtifacts,
          }),
          { status: 200 },
        );
      }
      const zipMatch = /\/actions\/artifacts\/(\d+)\/zip$/u.exec(reqUrl);
      if (zipMatch) {
        return new Response(zipById.get(Number(zipMatch[1])), { status: 200 });
      }
      if (reqUrl.includes("/pulls?state=closed")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ workflow_runs: [] }), {
        status: 200,
      });
    },
  });

  const maxArtifactBytes = 48 * 1024;
  const collector = createTelemetryCollector({
    client,
    nowMs: () => clockMs,
    maxArtifactCacheSize: 100,
    maxArtifactCacheBytes: maxArtifactBytes,
    artifactCacheTtlMs: 60_000,
  });

  assert.equal(
    typeof collector.getArtifactCacheBytes,
    "function",
    "collector must expose getArtifactCacheBytes()",
  );

  await collector.collectCycle({
    targets: [{ owner: "acme", repo: "app" }],
    snapshots: [],
    observedAt: new Date(clockMs).toISOString(),
  });
  assert.ok(
    (collector.getArtifactCacheBytes?.() ?? Number.POSITIVE_INFINITY) <=
      maxArtifactBytes,
    `artifact cache bytes (${collector.getArtifactCacheBytes?.()}) exceeded budget (${maxArtifactBytes})`,
  );
  assert.ok(
    collector.getArtifactCacheSize() <= 2,
    "artifact cache must evict oldest entries when byte budget is exceeded",
  );

  clockMs += 120_000;
  activeArtifacts = [];
  await collector.collectCycle({
    targets: [{ owner: "acme", repo: "app" }],
    snapshots: [],
    observedAt: new Date(clockMs).toISOString(),
  });
  assert.equal(
    collector.getArtifactCacheSize(),
    0,
    "expired artifact entries must be actively purged even when absent from GitHub listing",
  );
  assert.equal(collector.getArtifactCacheBytes?.(), 0);
});

test("createMonitorDaemon retains strictly projected ETag payloads across repeated cycles with rotating commit SHAs", async () => {
  let cycle = 0;
  const giantPrBody = "B".repeat(48 * 1024);
  const giantCheckLog = "L".repeat(48 * 1024);

  /** @type {typeof fetch} */
  const fetchImpl = async (url) => {
    const reqUrl = String(url);
    if (reqUrl.endsWith("/graphql")) {
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              pullRequests: { nodes: [] },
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
    if (reqUrl.includes("/contents/automation.json")) {
      return new Response(null, { status: 404 });
    }
    if (reqUrl.includes("/pulls?state=open")) {
      const sha = String(cycle).padStart(40, "a");
      return new Response(
        JSON.stringify([
          {
            number: 10,
            draft: false,
            mergeable: true,
            created_at: "2026-12-10T00:00:00Z",
            updated_at: "2026-12-10T00:00:00Z",
            body: giantPrBody,
            head: { sha, ref: "automation/issue-10" },
            base: { ref: "main" },
          },
        ]),
        { status: 200, headers: { etag: `"open-${cycle}"` } },
      );
    }
    if (reqUrl.includes("/check-runs")) {
      return new Response(
        JSON.stringify({
          check_runs: [
            {
              id: 100 + cycle,
              name: "CI Status",
              status: "completed",
              conclusion: "success",
              output: {
                title: "ok",
                summary: giantCheckLog,
                text: giantCheckLog,
              },
            },
          ],
        }),
        { status: 200, headers: { etag: `"checks-${cycle}"` } },
      );
    }
    if (reqUrl.includes("/pulls?state=closed")) {
      return new Response(
        JSON.stringify([
          {
            number: 9,
            title: "feat: merged",
            created_at: "2026-12-10T00:00:00Z",
            merged_at: "2026-12-10T00:10:00Z",
            body: giantPrBody,
            head: { ref: "automation/issue-9" },
            user: { type: "Bot", login: "automation-bot[bot]" },
            labels: [],
          },
        ]),
        { status: 200, headers: { etag: '"closed-1"' } },
      );
    }
    if (reqUrl.includes("/actions/artifacts")) {
      return new Response(JSON.stringify({ total_count: 0, artifacts: [] }), {
        status: 200,
        headers: { etag: '"art-1"' },
      });
    }
    return new Response(JSON.stringify({ workflow_runs: [] }), {
      status: 200,
      headers: { etag: `"runs-${reqUrl}"` },
    });
  };

  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo: "app" }],
    token: "tok",
    fetchImpl,
    cacheFilePath: null,
    reposRoot: "/nonexistent-worktree-root",
  });

  for (let i = 1; i <= 15; i += 1) {
    cycle = i;
    await daemon.runCycle();
  }
  const metrics = daemon.getMemoryStats?.();
  assert.ok(metrics, "daemon must expose getMemoryStats()");
  assert.ok(
    metrics.etagCacheBytes < 128 * 1024,
    `projected ETag cache should stay tiny (<128 KiB), got ${metrics.etagCacheBytes} bytes`,
  );
  daemon.stop();
});

test("GitHubEtagClient keeps AbortSignal active through response body reads and aborts stalled bodies", async () => {
  const client = createGitHubEtagClient({
    token: "tok",
    maxRetries: 0,
    requestTimeoutMs: 25,
    binaryTimeoutMs: 25,
    fetchImpl: async (url, init) => {
      const signal = init?.signal;
      assert.ok(signal, "fetchImpl must receive an AbortSignal");
      const reqUrl = String(url);
      if (reqUrl.includes("/stalled-json")) {
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            headers: new Headers({
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "42",
              "x-ratelimit-reset": "1800000000",
              "x-ratelimit-resource": "core",
            }),
            json: () =>
              new Promise((_resolve, reject) => {
                if (signal.aborted) {
                  reject(signal.reason);
                  return;
                }
                signal.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                });
              }),
          })
        );
      }
      if (reqUrl.includes("/stalled-bin")) {
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: () =>
              new Promise((_resolve, reject) => {
                if (signal.aborted) {
                  reject(signal.reason);
                  return;
                }
                signal.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                });
              }),
          })
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const okRes = await client.getJson("/repos/acme/app/ok");
  assert.deepEqual(okRes.data, { ok: true });
  await assert.rejects(
    () => client.getJson("/repos/acme/app/stalled-json"),
    /aborted due to timeout/u,
  );
  const budgetAfterStalledJson = client.getBudgetState();
  assert.equal(budgetAfterStalledJson.requestsSent, 2);
  assert.equal(budgetAfterStalledJson.remaining, 42);
  const downloadBinary = client.downloadBinary;
  assert.ok(downloadBinary, "client must expose downloadBinary");
  await assert.rejects(
    () => downloadBinary("/repos/acme/app/stalled-bin"),
    /aborted due to timeout/u,
  );
});
