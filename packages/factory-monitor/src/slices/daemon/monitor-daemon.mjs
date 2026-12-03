/**
 * Unattended, multi-repo, event-driven monitor daemon with conditional ETag fallback.
 */

import { EventEmitter } from "node:events";
import { existsSync, readFileSync, watch } from "node:fs";
import {
  loadConfig,
  parseGitHubPrSnapshot,
  readJsonlRecords,
} from "../../../../factory-core/src/index.mjs";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { createGitHubEtagClient } from "./github-etag-client.mjs";
import { resolveGitHubToken } from "./token-provider.mjs";

/** @typedef {import("../../shared/types.js").BottlenecksReport} BottlenecksReport */
/** @typedef {import("../../shared/types.js").FleetStatusReport} FleetStatusReport */
/** @typedef {import("../../shared/types.js").MonitoredRepoConfig} MonitoredRepoConfig */
/** @typedef {import("../../shared/types.js").RepoSnapshotInput} RepoSnapshotInput */
/** @typedef {import("../../shared/types.js").TraceQueryReport} TraceQueryReport */

const DEFAULT_POLL_INTERVAL_MS = 60_000;

/**
 * Load multi-repo monitor configuration from a JSON file (or `.factory.json` workspace fallback).
 * @param {string | undefined} configPath
 * @returns {readonly MonitoredRepoConfig[]}
 */
export function loadMonitoredRepos(configPath) {
  if (!configPath || !existsSync(configPath)) return [];
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  if (Array.isArray(raw?.repositories)) {
    const repos = /** @type {Record<string, unknown>[]} */ (raw.repositories);
    return repos
      .filter(
        (r) =>
          r &&
          typeof r.owner === "string" &&
          typeof r.repo === "string" &&
          r.owner.trim() !== "" &&
          r.repo.trim() !== "",
      )
      .map((r) =>
        Object.freeze({
          owner: String(r.owner).trim(),
          repo: String(r.repo).trim(),
          ...(typeof r.configPath === "string"
            ? { configPath: r.configPath }
            : {}),
          ...(typeof r.defaultBranch === "string"
            ? { defaultBranch: r.defaultBranch }
            : {}),
          ...(typeof r.maxConcurrent === "number"
            ? { maxConcurrent: r.maxConcurrent }
            : {}),
        }),
      );
  }
  return [];
}

/**
 * Fetch open PR snapshots for one repository via conditional ETag GitHub REST calls.
 * @param {ReturnType<typeof createGitHubEtagClient>} client
 * @param {MonitoredRepoConfig} target
 * @param {string} observedAt
 * @returns {Promise<RepoSnapshotInput>}
 */
export async function fetchRepoSnapshot(client, target, observedAt) {
  const { owner, repo } = target;
  const pullsRes = await client.getJson(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=50`,
  );
  const rawPulls = Array.isArray(pullsRes.data) ? pullsRes.data : [];
  const prs = [];

  for (const pr of rawPulls) {
    const sha = pr?.head?.sha;
    if (typeof pr?.number !== "number" || typeof sha !== "string") continue;
    const checksRes = await client.getJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
    );
    const checkRuns = Array.isArray(checksRes.data?.check_runs)
      ? /** @type {Record<string, unknown>[]} */ (checksRes.data.check_runs)
      : [];
    prs.push(
      parseGitHubPrSnapshot({
        number: pr.number,
        headSha: sha,
        baseRef: pr.base?.ref ?? target.defaultBranch ?? "main",
        state: "OPEN",
        isDraft: Boolean(pr.draft),
        mergeable: "MERGEABLE",
        reviewDecision: "",
        checks: checkRuns.map((c) => ({
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
        })),
        reviewThreads: [],
        priorCommitRollups: [],
      }),
    );
  }

  let maxConcurrent = target.maxConcurrent ?? 4;
  if (target.configPath && existsSync(target.configPath)) {
    try {
      const cfg = loadConfig(
        { [target.configPath]: readFileSync(target.configPath, "utf8") },
        { configPath: target.configPath },
      );
      maxConcurrent = Math.max(1, cfg.conveyor.conwip.lowWater || 4);
    } catch {
      maxConcurrent = target.maxConcurrent ?? 4;
    }
  }

  return Object.freeze({
    owner,
    repo,
    observedAt,
    prs: Object.freeze(prs),
    activeWipSlots: prs.length,
    maxConcurrent,
  });
}

/**
 * Create an event-driven multi-repo monitor daemon with conditional ETag fallback.
 * @param {{
 *   readonly repos: readonly MonitoredRepoConfig[];
 *   readonly telemetryFile?: string;
 *   readonly pollIntervalMs?: number;
 *   readonly fetchImpl?: typeof fetch;
 *   readonly nowMs?: () => number;
 *   readonly token?: string | null;
 *   readonly fetchRepo?: (target: MonitoredRepoConfig, observedAt: string) => Promise<RepoSnapshotInput>;
 * }} options
 */
export function createMonitorDaemon(options) {
  const events = new EventEmitter();
  const nowMs = options.nowMs ?? Date.now;
  const pollIntervalMs = Math.max(
    1000,
    options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
  );
  const resolved =
    options.token !== undefined
      ? { token: options.token, source: "explicit" }
      : resolveGitHubToken();
  const client = createGitHubEtagClient({
    token: resolved.token,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    nowMs,
  });

  /** @type {FleetStatusReport} */
  let statusReport = computeFleetStatus([], {
    observedAt: new Date(nowMs()).toISOString(),
  });
  /** @type {BottlenecksReport} */
  let bottlenecksReport = analyzeBottlenecks({
    observedAt: new Date(nowMs()).toISOString(),
  });
  /** @type {TraceQueryReport} */
  let traceReport = queryTraces([], {
    observedAt: new Date(nowMs()).toISOString(),
  });

  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  /** @type {ReturnType<typeof watch> | null} */
  let watcher = null;
  let running = false;

  async function runCycle() {
    if (running) return getState();
    running = true;
    try {
      const observedAt = new Date(nowMs()).toISOString();
      const snapshots = [];
      for (const target of options.repos) {
        const snap = options.fetchRepo
          ? await options.fetchRepo(target, observedAt)
          : await fetchRepoSnapshot(client, target, observedAt);
        snapshots.push(snap);
      }
      const telemetryRecords =
        options.telemetryFile && existsSync(options.telemetryFile)
          ? readJsonlRecords(options.telemetryFile)
          : [];
      statusReport = computeFleetStatus(snapshots, { observedAt });
      bottlenecksReport = analyzeBottlenecks({
        events: telemetryRecords,
        repoSnapshots: snapshots,
        observedAt,
      });
      traceReport = queryTraces(telemetryRecords, { observedAt });
      const state = getState();
      events.emit("update", state);
      return state;
    } finally {
      running = false;
    }
  }

  function getState() {
    return Object.freeze({
      status: statusReport,
      bottlenecks: bottlenecksReport,
      traces: traceReport,
      budget: client.getBudgetState(),
      tokenSource: resolved.source,
    });
  }

  async function start() {
    await runCycle();
    if (options.telemetryFile && existsSync(options.telemetryFile)) {
      watcher = watch(options.telemetryFile, () => {
        void runCycle();
      });
    }
    timer = setInterval(() => {
      void runCycle();
    }, pollIntervalMs);
    timer.unref();
    events.on("wake", () => {
      void runCycle();
    });
    return getState();
  }

  function triggerEvent(reason = "external-event") {
    events.emit("wake", reason);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    events.removeAllListeners();
  }

  return Object.freeze({
    events,
    runCycle,
    triggerEvent,
    start,
    stop,
    getState,
  });
}
