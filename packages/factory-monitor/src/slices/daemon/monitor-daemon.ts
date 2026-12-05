/**
 * Unattended, multi-repo, event-driven monitor daemon with conditional ETag fallback.
 */

import { EventEmitter } from "node:events";
import { existsSync, readFileSync, watch } from "node:fs";
import { readJsonlRecords } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  FleetStatusReport,
  MonitoredRepoConfig,
  RateLimitBudgetState,
  RepoSnapshotInput,
  TraceQueryReport,
} from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { createGitHubEtagClient } from "./github-etag-client.ts";
import { fetchRepoSnapshot } from "./repo-snapshot-fetcher.ts";
import { resolveGitHubToken, scrubToken } from "./token-provider.ts";

const DEFAULT_POLL_INTERVAL_MS = 60_000;

export { fetchRepoSnapshot };

/**
 * Load multi-repo monitor configuration from a JSON file (or `.factory.json` workspace fallback).
 */
export function loadMonitoredRepos(
  configPath?: string,
): readonly MonitoredRepoConfig[] {
  if (!configPath || !existsSync(configPath)) return [];
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as {
    repositories?: unknown;
  };
  if (Array.isArray(raw?.repositories)) {
    const repos = raw.repositories as Record<string, unknown>[];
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

export interface MonitorDaemonOptions {
  readonly repos: readonly MonitoredRepoConfig[];
  readonly telemetryFile?: string;
  readonly pollIntervalMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly token?: string | null;
  readonly fetchRepo?: (
    target: MonitoredRepoConfig,
    observedAt: string,
  ) => Promise<RepoSnapshotInput>;
}

export interface MonitorDaemonState {
  readonly snapshots: readonly RepoSnapshotInput[];
  readonly status: FleetStatusReport;
  readonly bottlenecks: BottlenecksReport;
  readonly traces: TraceQueryReport;
  readonly budget: RateLimitBudgetState;
  readonly tokenSource: string;
  readonly errors: readonly {
    readonly repository: string;
    readonly message: string;
  }[];
  readonly lastError: string | null;
}

/**
 * Create an event-driven multi-repo monitor daemon with conditional ETag fallback.
 */
export function createMonitorDaemon(options: MonitorDaemonOptions) {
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

  const snapshotByRepo = new Map<string, RepoSnapshotInput>();
  let lastSnapshots: readonly RepoSnapshotInput[] = Object.freeze([]);
  let lastErrors: readonly {
    readonly repository: string;
    readonly message: string;
  }[] = Object.freeze([]);
  let lastError: string | null = null;
  let statusReport: FleetStatusReport = computeFleetStatus([], {
    observedAt: new Date(nowMs()).toISOString(),
  });
  let bottlenecksReport: BottlenecksReport = analyzeBottlenecks({
    observedAt: new Date(nowMs()).toISOString(),
  });
  let traceReport: TraceQueryReport = queryTraces([], {
    observedAt: new Date(nowMs()).toISOString(),
  });

  let timer: ReturnType<typeof setInterval> | null = null;
  let watcher: ReturnType<typeof watch> | null = null;
  let running = false;

  async function runCycle(): Promise<MonitorDaemonState> {
    if (running) return getState();
    running = true;
    try {
      const observedAt = new Date(nowMs()).toISOString();
      const snapshots: RepoSnapshotInput[] = [];
      const cycleErrors: {
        readonly repository: string;
        readonly message: string;
      }[] = [];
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

  function scheduleBackgroundCycle(): void {
    runCycle().catch((error: unknown) => {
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

  function getState(): MonitorDaemonState {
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

  async function start(): Promise<MonitorDaemonState> {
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

  function triggerEvent(reason = "external-event"): void {
    events.emit("wake", reason);
  }

  function stop(): void {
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
