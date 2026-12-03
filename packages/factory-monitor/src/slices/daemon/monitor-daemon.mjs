/**
 * Unattended, multi-repo, event-driven monitor daemon with conditional ETag fallback.
 */

import { EventEmitter } from "node:events";
import { existsSync, readFileSync, watch } from "node:fs";
import { readJsonlRecords } from "../../../../factory-core/src/index.mjs";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { createGitHubEtagClient } from "./github-etag-client.mjs";
import { fetchRepoSnapshot } from "./repo-snapshot-fetcher.mjs";
import { resolveGitHubToken, scrubToken } from "./token-provider.mjs";

/** @typedef {import("../../shared/types.js").BottlenecksReport} BottlenecksReport */
/** @typedef {import("../../shared/types.js").FleetStatusReport} FleetStatusReport */
/** @typedef {import("../../shared/types.js").MonitoredRepoConfig} MonitoredRepoConfig */
/** @typedef {import("../../shared/types.js").RepoSnapshotInput} RepoSnapshotInput */
/** @typedef {import("../../shared/types.js").TraceQueryReport} TraceQueryReport */

const DEFAULT_POLL_INTERVAL_MS = 60_000;

export { fetchRepoSnapshot };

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

  /** @type {Map<string, RepoSnapshotInput>} */
  const snapshotByRepo = new Map();
  /** @type {readonly RepoSnapshotInput[]} */
  let lastSnapshots = Object.freeze([]);
  /** @type {readonly { readonly repository: string; readonly message: string }[]} */
  let lastErrors = Object.freeze([]);
  /** @type {string | null} */
  let lastError = null;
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
      /** @type {RepoSnapshotInput[]} */
      const snapshots = [];
      /** @type {{ readonly repository: string; readonly message: string }[]} */
      const cycleErrors = [];
      for (const target of options.repos) {
        const repoKey = `${target.owner}/${target.repo}`;
        try {
          const snap = options.fetchRepo
            ? await options.fetchRepo(target, observedAt)
            : await fetchRepoSnapshot(client, target, observedAt);
          snapshotByRepo.set(repoKey, snap);
          snapshots.push(snap);
        } catch (error) {
          const message = scrubToken(
            error instanceof Error ? error.message : String(error),
            resolved.token,
          );
          cycleErrors.push(Object.freeze({ repository: repoKey, message }));
          const previous = snapshotByRepo.get(repoKey);
          if (previous) {
            snapshots.push(previous);
          }
        }
      }
      const telemetryRecords =
        options.telemetryFile && existsSync(options.telemetryFile)
          ? readJsonlRecords(options.telemetryFile)
          : [];
      lastSnapshots = Object.freeze(snapshots);
      lastErrors = Object.freeze(cycleErrors);
      lastError = cycleErrors[0]?.message ?? null;
      statusReport = computeFleetStatus(snapshots, { observedAt });
      bottlenecksReport = analyzeBottlenecks({
        events: telemetryRecords,
        repoSnapshots: snapshots,
        observedAt,
      });
      traceReport = queryTraces(telemetryRecords, { observedAt });
      const state = getState();
      events.emit("update", state);
      if (cycleErrors.length > 0) {
        events.emit("cycle-error", {
          message: cycleErrors
            .map((e) => `${e.repository}: ${e.message}`)
            .join("; "),
          errors: lastErrors,
          observedAt,
        });
      }
      return state;
    } finally {
      running = false;
    }
  }

  function scheduleBackgroundCycle() {
    runCycle().catch((error) => {
      const message = scrubToken(
        error instanceof Error ? error.message : String(error),
        resolved.token,
      );
      lastError = message;
      lastErrors = Object.freeze([Object.freeze({ repository: "*", message })]);
      events.emit("cycle-error", {
        message,
        errors: lastErrors,
        observedAt: new Date(nowMs()).toISOString(),
      });
    });
  }

  function getState() {
    return Object.freeze({
      snapshots: lastSnapshots,
      status: statusReport,
      bottlenecks: bottlenecksReport,
      traces: traceReport,
      budget: client.getBudgetState(),
      tokenSource: resolved.source,
      errors: lastErrors,
      lastError,
    });
  }

  async function start() {
    await runCycle();
    if (options.telemetryFile && existsSync(options.telemetryFile)) {
      watcher = watch(options.telemetryFile, () => {
        scheduleBackgroundCycle();
      });
    }
    timer = setInterval(() => {
      scheduleBackgroundCycle();
    }, pollIntervalMs);
    timer.unref();
    events.on("wake", () => {
      scheduleBackgroundCycle();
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
