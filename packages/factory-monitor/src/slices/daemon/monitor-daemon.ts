/**
 * Unattended, multi-repo, event-driven monitor daemon with conditional ETag fallback,
 * dynamic `--org` repository discovery, and decoupled per-repo `.factory.json` convention tracking.
 */

import { EventEmitter } from "node:events";
import { existsSync, watch } from "node:fs";
import {
  type KpiRollup,
  readJsonlRecords,
} from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  CollectorErrorEntry,
  CollectorMetadata,
  FleetStatusReport,
  MonitoredRepoConfig,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoSnapshotInput,
  TraceQueryReport,
} from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { createGitHubEtagClient } from "./github-etag-client.ts";
import {
  type LoadedMonitorConfig,
  loadMonitorConfig,
  loadMonitoredRepos,
} from "./monitor-config.ts";
import {
  discoverOrgRepositories,
  mergeRediscoveredRepos,
  mergeRepoTargets,
} from "./org-discovery.ts";
import {
  createGitHubRepoConfigProvider,
  type RepoConfigProvider,
} from "./repo-config-provider.ts";
import { fetchRepoSnapshot } from "./repo-snapshot-fetcher.ts";
import { resolveGitHubToken, scrubToken } from "./token-provider.ts";

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_DISCOVERY_INTERVAL_CYCLES = 5;
const MAX_HISTORY_ROLLUPS = 24;

export {
  fetchRepoSnapshot,
  type LoadedMonitorConfig,
  loadMonitorConfig,
  loadMonitoredRepos,
};

export interface MonitorDaemonOptions {
  readonly repos: readonly MonitoredRepoConfig[];
  readonly org?: string;
  readonly telemetryFile?: string;
  readonly pollIntervalMs?: number;
  readonly perfBudgetMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly token?: string | null;
  readonly tokenCmd?: string;
  readonly configProvider?: RepoConfigProvider;
  readonly discoveryConcurrency?: number;
  readonly discoveryIntervalCycles?: number;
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
  readonly repoConventions: readonly RepoConventionSummary[];
  readonly history: readonly KpiRollup[];
  readonly collector: CollectorMetadata;
  readonly tokenSource: string;
  readonly errors: readonly CollectorErrorEntry[];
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
  const discoveryIntervalCycles = Math.max(
    1,
    options.discoveryIntervalCycles ?? DEFAULT_DISCOVERY_INTERVAL_CYCLES,
  );
  const resolved =
    options.token !== undefined
      ? { token: options.token, source: "explicit" }
      : resolveGitHubToken({
          ...(options.tokenCmd ? { tokenCmd: options.tokenCmd } : {}),
        });
  const client = createGitHubEtagClient({
    token: resolved.token,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    nowMs,
  });
  const configProvider =
    options.configProvider ?? createGitHubRepoConfigProvider(client);

  const snapshotByRepo = new Map<string, RepoSnapshotInput>();
  const conventionByRepo = new Map<string, RepoConventionSummary>();
  let discoveredRepos: readonly MonitoredRepoConfig[] = Object.freeze([]);
  let lastDiscoverySucceeded = false;
  let lastSnapshots: readonly RepoSnapshotInput[] = Object.freeze([]);
  let lastConventions: readonly RepoConventionSummary[] = Object.freeze([]);
  let lastErrors: readonly CollectorErrorEntry[] = Object.freeze([]);
  let lastError: string | null = null;
  let cycleCount = 0;
  const rollupHistory: KpiRollup[] = [];
  const initObservedAt = new Date(nowMs()).toISOString();
  let statusReport: FleetStatusReport = computeFleetStatus([], {
    observedAt: initObservedAt,
  });
  let bottlenecksReport: BottlenecksReport = analyzeBottlenecks({
    observedAt: initObservedAt,
    ...(options.perfBudgetMs !== undefined
      ? { perfBudgetMs: options.perfBudgetMs }
      : {}),
  });
  let traceReport: TraceQueryReport = queryTraces([], {
    observedAt: initObservedAt,
  });

  let timer: ReturnType<typeof setInterval> | null = null;
  let watcher: ReturnType<typeof watch> | null = null;
  let running = false;

  async function refreshTargets(
    cycleErrors: CollectorErrorEntry[],
  ): Promise<readonly MonitoredRepoConfig[]> {
    const isPeriodicCadence =
      cycleCount === 1 || (cycleCount - 1) % discoveryIntervalCycles === 0;
    const shouldDiscover =
      Boolean(options.org) &&
      (isPeriodicCadence ||
        !lastDiscoverySucceeded ||
        discoveredRepos.length === 0);
    if (options.org && shouldDiscover) {
      try {
        const discovered = await discoverOrgRepositories({
          client,
          org: options.org,
          configProvider,
          ...(options.discoveryConcurrency !== undefined
            ? { concurrency: options.discoveryConcurrency }
            : {}),
        });
        lastDiscoverySucceeded = true;
        discoveredRepos = mergeRediscoveredRepos(
          discoveredRepos,
          discovered.repositories,
          discovered.errors,
        );
        for (const summary of discovered.conventions) {
          conventionByRepo.set(summary.repository, summary);
        }
        for (const err of discovered.errors) {
          cycleErrors.push(
            Object.freeze({
              repository: err.repository,
              message: scrubToken(err.message, resolved.token),
            }),
          );
        }
      } catch (error) {
        lastDiscoverySucceeded = false;
        const msg = error instanceof Error ? error.message : String(error);
        cycleErrors.push(
          Object.freeze({
            repository: `org:${options.org}`,
            message: scrubToken(msg, resolved.token),
          }),
        );
      }
    }

    const targets = mergeRepoTargets(discoveredRepos, options.repos);
    const shouldLoadExplicitConfig =
      options.configProvider !== undefined || options.fetchRepo === undefined;
    if (shouldLoadExplicitConfig) {
      for (const target of options.repos) {
        const key = `${target.owner}/${target.repo}`;
        if (!isPeriodicCadence && conventionByRepo.has(key)) continue;
        try {
          const cfg = await configProvider.loadRepoConfig(target);
          conventionByRepo.set(key, cfg.summary);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          cycleErrors.push(
            Object.freeze({
              repository: key,
              message: `.factory.json convention load failed: ${scrubToken(msg, resolved.token)}`,
            }),
          );
        }
      }
    }
    return targets;
  }

  async function runCycle(): Promise<MonitorDaemonState> {
    if (running) return getState();
    running = true;
    try {
      cycleCount += 1;
      const observedAt = new Date(nowMs()).toISOString();
      const snapshots: RepoSnapshotInput[] = [];
      const cycleErrors: CollectorErrorEntry[] = [];
      const targets = await refreshTargets(cycleErrors);

      for (const target of targets) {
        const repoKey = `${target.owner}/${target.repo}`;
        const convention = conventionByRepo.get(repoKey);
        const conwipHigh = convention?.conwipHighWater ?? null;
        const enrichedTarget: MonitoredRepoConfig =
          target.maxConcurrent === undefined &&
          conwipHigh !== null &&
          conwipHigh > 0
            ? Object.freeze({ ...target, maxConcurrent: conwipHigh })
            : target;
        try {
          const snap = options.fetchRepo
            ? await options.fetchRepo(enrichedTarget, observedAt)
            : await fetchRepoSnapshot(
                client,
                enrichedTarget,
                observedAt,
                convention,
                (warning) =>
                  cycleErrors.push(
                    Object.freeze({
                      repository: repoKey,
                      message: scrubToken(warning, resolved.token),
                    }),
                  ),
              );
          snapshotByRepo.set(repoKey, snap);
          snapshots.push(snap);
        } catch (error) {
          const message = scrubToken(
            error instanceof Error ? error.message : String(error),
            resolved.token,
          );
          cycleErrors.push(Object.freeze({ repository: repoKey, message }));
          const previous = snapshotByRepo.get(repoKey);
          if (previous) snapshots.push(previous);
        }
      }

      const telemetryRecords =
        options.telemetryFile && existsSync(options.telemetryFile)
          ? readJsonlRecords(options.telemetryFile)
          : [];
      lastSnapshots = Object.freeze(snapshots);
      lastConventions = Object.freeze(
        targets
          .map((t) => conventionByRepo.get(`${t.owner}/${t.repo}`))
          .filter((c): c is RepoConventionSummary => c !== undefined),
      );
      lastErrors = Object.freeze(cycleErrors);
      lastError = cycleErrors[0]?.message ?? null;
      statusReport = computeFleetStatus(snapshots, { observedAt });
      bottlenecksReport = analyzeBottlenecks({
        events: telemetryRecords,
        repoSnapshots: snapshots,
        observedAt,
        ...(options.perfBudgetMs !== undefined
          ? { perfBudgetMs: options.perfBudgetMs }
          : {}),
      });
      traceReport = queryTraces(telemetryRecords, { observedAt });
      rollupHistory.push(bottlenecksReport.kpiRollup);
      if (rollupHistory.length > MAX_HISTORY_ROLLUPS) {
        rollupHistory.shift();
      }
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
    const collector: CollectorMetadata = Object.freeze({
      discoveryMode: options.org ? "org" : "configured",
      ...(options.org ? { org: options.org } : {}),
      pollIntervalMs,
      tokenSource: resolved.source,
      cycleCount,
      errors: lastErrors,
    });
    return Object.freeze({
      snapshots: lastSnapshots,
      status: statusReport,
      bottlenecks: bottlenecksReport,
      traces: traceReport,
      budget: client.getBudgetState(),
      repoConventions: lastConventions,
      history: Object.freeze([...rollupHistory]),
      collector,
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
