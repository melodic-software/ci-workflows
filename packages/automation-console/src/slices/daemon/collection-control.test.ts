import assert from "node:assert/strict";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  createGitHubEtagClient,
  createMonitorDaemon,
  loadMonitorConfig,
} from "./index.ts";
import { createRepoPartitionedCache } from "./repo-partitioned-cache.ts";

const RESET_ISO = "2026-12-13T20:00:00.000Z";
const RESET_SEC = String(Date.parse(RESET_ISO) / 1000);

/**
 * GitHub stand-in that answers every list with an ETag, honors If-None-Match with
 * `304`, and counts what it served so tests can compare against the monitor's view.
 */
function createGitHub(
  budget: { readonly remaining?: string; readonly limit?: string } = {},
) {
  const served = { full: 0, notModified: 0, conditional: 0 };
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    const headers = {
      etag: `"${target}"`,
      "x-ratelimit-limit": budget.limit ?? "5000",
      "x-ratelimit-remaining": budget.remaining ?? "4321",
      "x-ratelimit-reset": RESET_SEC,
      "x-ratelimit-resource": target.endsWith("/graphql") ? "graphql" : "core",
    };
    const sentTag = new Headers(init?.headers).get("if-none-match");
    if (sentTag !== null) served.conditional += 1;
    if (sentTag === headers.etag) {
      served.notModified += 1;
      return new Response(null, { status: 304, headers });
    }
    served.full += 1;
    const body = target.endsWith("/graphql") ? { data: {} } : [];
    return new Response(JSON.stringify(body), { status: 200, headers });
  };
  return { served, fetchImpl };
}

function stateFiles(dir: string) {
  return {
    cacheFilePath: path.join(dir, "artifact-cache.jsonl"),
    settings: path.join(dir, "settings.json"),
    etags: path.join(dir, "etag-cache.json"),
  };
}

const BASE = {
  repos: [{ owner: "acme", repo: "app" }],
  token: "tok",
  enableLiveTelemetry: false,
  reposRoot: "/nonexistent-worktree-root",
};

test("each cycle logs one line with this cycle's requests, 304 hits, remaining budget, and reset", async () => {
  const github = createGitHub();
  const lines: string[] = [];
  const daemon = createMonitorDaemon({
    ...BASE,
    fetchImpl: github.fetchImpl,
    nowMs: () => Date.parse("2026-12-13T19:00:00Z"),
    cacheFilePath: null,
    log: (line) => lines.push(line),
  });

  await daemon.runCycle();
  const first = { ...github.served };
  await daemon.runCycle();
  daemon.stop();

  assert.equal(lines.length, 2);
  assert.match(
    lines[0] ?? "",
    new RegExp(
      `^automation-console: cycle v1 cycle=1 outcome=\\w+ requests=${first.full} not_modified=${first.notModified} `,
      "u",
    ),
  );
  const secondFull = github.served.full - first.full;
  const secondNotModified = github.served.notModified - first.notModified;
  assert.ok(secondNotModified > 0, "second cycle must reuse ETags");
  assert.match(
    lines[1] ?? "",
    new RegExp(
      ` cycle=2 outcome=\\w+ requests=${secondFull} not_modified=${secondNotModified} `,
      "u",
    ),
  );
  assert.match(
    lines[1] ?? "",
    / rest_remaining=4321 rest_limit=5000 rest_reset=2026-12-13T20:00:00\.000Z /u,
  );
  assert.match(lines[1] ?? "", / interval_s=60$/u);
});

test("the ETag cache survives a restart, so the first cycle after it sends If-None-Match", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fm-etag-"));
  try {
    const files = stateFiles(dir);
    const before = createGitHub();
    const first = createMonitorDaemon({
      ...BASE,
      fetchImpl: before.fetchImpl,
      cacheFilePath: files.cacheFilePath,
    });
    await first.runCycle();
    first.stop();
    assert.equal(before.served.conditional, 0);
    assert.ok(existsSync(files.etags), "stop() must persist the ETag cache");

    const after = createGitHub();
    const restarted = createMonitorDaemon({
      ...BASE,
      fetchImpl: after.fetchImpl,
      cacheFilePath: files.cacheFilePath,
    });
    await restarted.runCycle();
    restarted.stop();
    assert.ok(after.served.notModified > 0);
    assert.equal(
      restarted.getState().budget.notModifiedHits,
      after.served.notModified,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unwritable ETag cache file is reported as a cycle error instead of failing the cycle", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fm-etag-unwritable-"));
  try {
    const blocker = path.join(dir, "not-a-directory");
    writeFileSync(blocker, "");
    const daemon = createMonitorDaemon({
      ...BASE,
      fetchImpl: createGitHub().fetchImpl,
      cacheFilePath: null,
      etagCacheFilePath: path.join(blocker, "etag-cache.json"),
    });

    const state = await daemon.runCycle();
    daemon.stop();

    assert.equal(state.collector.cycleCount, 1);
    assert.ok(
      state.collector.errors.some((e) =>
        e.message.startsWith("ETag disk cache write failed:"),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the client refuses requests below the budget reserve until the rate-limit window resets", async () => {
  let now = Date.parse("2026-12-13T19:00:00Z");
  let calls = 0;
  const client = createGitHubEtagClient({
    token: "tok",
    nowMs: () => now,
    budgetReserve: 2000,
    fetchImpl: async () => {
      calls += 1;
      return new Response("[]", {
        status: 200,
        headers: {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "1999",
          "x-ratelimit-reset": RESET_SEC,
        },
      });
    },
  });

  await client.getJson("/repos/acme/app/pulls");
  await assert.rejects(
    () => client.getJson("/repos/acme/app/issues"),
    /GitHub API budget reserve: 1999 of 5000 rest requests left, below the reserve of 2000\. Collection resumes after 2026-12-13T20:00:00\.000Z\./u,
  );
  await assert.rejects(
    () =>
      client.downloadBinary?.("/repos/acme/app/actions/artifacts/1/zip") ??
      Promise.resolve(),
    /budget reserve/u,
  );
  assert.equal(calls, 1);
  assert.equal(client.getReserveBreach?.()?.resetAtIso, RESET_ISO);

  now = Date.parse(RESET_ISO);
  await client.getJson("/repos/acme/app/issues");
  assert.equal(calls, 2);
});

test("the reserve never exceeds half of a low window limit", async () => {
  const client = createGitHubEtagClient({
    token: "tok",
    nowMs: () => Date.parse("2026-12-13T19:00:00Z"),
    budgetReserve: 2000,
    fetchImpl: async () =>
      new Response("[]", {
        status: 200,
        headers: {
          "x-ratelimit-limit": "1000",
          "x-ratelimit-remaining": "900",
          "x-ratelimit-reset": RESET_SEC,
        },
      }),
  });
  await client.getJson("/repos/acme/app/pulls");
  assert.equal(client.getReserveBreach?.(), null);
  await client.getJson("/repos/acme/app/issues");
});

test("a scheduled cycle below the reserve is skipped, logged, and shown as budget-reserve", async () => {
  let now = Date.parse("2026-12-13T19:00:00Z");
  const github = createGitHub({ remaining: "1500" });
  const lines: string[] = [];
  const daemon = createMonitorDaemon({
    ...BASE,
    fetchImpl: github.fetchImpl,
    nowMs: () => now,
    cacheFilePath: null,
    log: (line) => lines.push(line),
  });

  const throttled = await daemon.runCycle();
  assert.ok(
    throttled.errors.some((e) => /GitHub API budget reserve/u.test(e.message)),
  );
  const collection = daemon.getState().collector.collection;
  assert.equal(collection?.state, "budget-reserve");
  assert.equal(collection?.resumeAt, RESET_ISO);

  const callsBeforeStart = github.served.full + github.served.notModified;
  await daemon.start();
  assert.equal(
    github.served.full + github.served.notModified,
    callsBeforeStart,
  );
  assert.equal(daemon.getState().collector.cycleCount, 1);
  assert.match(
    lines.at(-1) ?? "",
    /^automation-console: cycle v1 outcome=skipped reason=budget-reserve pool=rest remaining=1500 limit=5000 reserve=2000 reset=2026-12-13T20:00:00\.000Z$/u,
  );

  now = Date.parse(RESET_ISO);
  const updated = once(daemon.events, "update");
  daemon.triggerEvent("window-reset");
  await updated;
  assert.equal(daemon.getState().collector.cycleCount, 2);
  daemon.stop();
});

test("switching collection off persists, stops event cycles, and survives a restart until reset", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fm-settings-"));
  try {
    const files = stateFiles(dir);
    const github = createGitHub();
    const calls = () => github.served.full + github.served.notModified;
    const first = createMonitorDaemon({
      ...BASE,
      fetchImpl: github.fetchImpl,
      cacheFilePath: files.cacheFilePath,
    });
    await first.start();
    const paused = first.updateSettings({ enabled: false });
    assert.equal(paused.collector.collection?.state, "paused");
    assert.equal(paused.collector.collection?.source, "app");
    const saved = JSON.parse(readFileSync(files.settings, "utf8")) as {
      readonly enabled: boolean;
      readonly pollIntervalMs?: number;
    };
    assert.equal(saved.enabled, false);
    assert.equal(saved.pollIntervalMs, undefined);
    const callsWhilePaused = calls();
    first.triggerEvent("ignored-while-off");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(calls(), callsWhilePaused);
    first.stop();

    const restarted = createMonitorDaemon({
      ...BASE,
      fetchImpl: github.fetchImpl,
      cacheFilePath: files.cacheFilePath,
      enabled: true,
      pollIntervalMs: 120_000,
    });
    const startState = await restarted.start();
    assert.equal(calls(), callsWhilePaused);
    assert.equal(startState.collector.cycleCount, 0);
    assert.equal(startState.collector.collection?.state, "paused");
    assert.equal(startState.collector.pollIntervalMs, 120_000);

    const resumed = once(restarted.events, "update");
    restarted.updateSettings({ enabled: true, pollIntervalMs: 300_000 });
    await resumed;
    assert.equal(restarted.getState().collector.cycleCount, 1);
    assert.equal(restarted.getState().collector.pollIntervalMs, 300_000);
    assert.throws(
      () => restarted.updateSettings({ pollIntervalMs: 5000 }),
      RangeError,
    );

    const reset = restarted.updateSettings({ reset: true });
    assert.equal(reset.collector.collection?.source, "config");
    assert.equal(reset.collector.pollIntervalMs, 120_000);
    assert.equal(existsSync(files.settings), false);
    restarted.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("monitor config files can set the collection switch and budget reserve", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fm-config-"));
  try {
    const file = path.join(dir, "monitor.json");
    writeFileSync(file, JSON.stringify({ enabled: false, budgetReserve: 500 }));
    const config = loadMonitorConfig(file);
    assert.equal(config.enabled, false);
    assert.equal(config.budgetReserve, 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a busy repository cannot evict another repository's cached artifacts", () => {
  const entry = (repository: string, id: number) => ({ id, repository });

  const capped = createRepoPartitionedCache<
    number,
    {
      readonly id: number;
      readonly repository: string;
    }
  >({
    maxEntriesPerRepo: 3,
    maxEntries: 100,
  });
  for (const id of [1, 2, 3]) capped.set(id, entry("acme/quiet", id));
  for (let id = 100; id < 110; id += 1) capped.set(id, entry("acme/busy", id));
  assert.deepEqual(
    [1, 2, 3].map((id) => capped.get(id)?.repository),
    ["acme/quiet", "acme/quiet", "acme/quiet"],
  );
  assert.deepEqual(
    [106, 107, 108, 109].map((id) => capped.get(id) !== undefined),
    [false, true, true, true],
  );
  assert.equal(capped.size(), 6);

  const shared = createRepoPartitionedCache<
    number,
    {
      readonly id: number;
      readonly repository: string;
    }
  >({
    maxEntriesPerRepo: 50,
    maxEntries: 4,
  });
  for (const id of [1, 2]) shared.set(id, entry("acme/quiet", id));
  for (let id = 100; id < 110; id += 1) shared.set(id, entry("acme/busy", id));
  assert.equal(shared.size(), 4);
  assert.equal(shared.get(1)?.repository, "acme/quiet");
  assert.equal(shared.get(2)?.repository, "acme/quiet");
  assert.equal(shared.get(100), undefined);
});
