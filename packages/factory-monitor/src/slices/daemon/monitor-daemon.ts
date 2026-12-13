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
  RepoConventionSummary,
  RepoMainRedBreakdown,
  RepoSnapshotInput,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { computeFleetStatus } from "../status/index.mjs";
import { queryTraces } from "../trace/index.mjs";
import { startCollection } from "./collection-time.ts";
import { createGitHubEtagClient } from "./github-etag-client.ts";
import { computeMainRedBreakdown } from "./main-branch-red.ts";
import type {
  MonitorDaemonOptions,
  MonitorDaemonState,
} from "./monitor-config.ts";
import {
  type RefreshTargetsState,
  refreshMonitoredTargets,
} from "./org-discovery.ts";
import { createGitHubRepoConfigProvider } from "./repo-config-provider.ts";
import { collectRepoSnapshotsBatch } from "./repo-snapshot-batch.ts";
import { fetchRepoSnapshot } from "./repo-snapshot-fetcher.ts";
import { createTelemetryCollector } from "./telemetry-collector.ts";
import { filterRecordsSince, parseSinceCutoff } from "./telemetry-since.ts";
import { resolveGitHubToken, scrubToken } from "./token-provider.ts";
import { createWorktreeCycle } from "./worktree-cycle.ts";

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_DISCOVERY_INTERVAL_CYCLES = 5;
const DEFAULT_REPO_FETCH_CONCURRENCY = 4;
const MAX_HISTORY_ROLLUPS = 24;

export {
  type LoadedMonitorConfig,
  loadMonitorConfig,
  loadMonitoredRepos,
  type MonitorDaemonOptions,
  type MonitorDaemonState,
} from "./monitor-config.ts";
export { fetchRepoSnapshot };

/** Run bounded read-only collection cycles and publish the resulting snapshots. */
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

  const repoFetchConcurrency = Math.max(
    1,
    options.repoFetchConcurrency ?? DEFAULT_REPO_FETCH_CONCURRENCY,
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
  const enableLiveTelemetry =
    options.enableLiveTelemetry !== false && options.fetchRepo === undefined;
  const auditCycle = createWorktreeCycle(options);
  const snapshotByRepo = new Map<string, RepoSnapshotInput>();
  const conventionByRepo = new Map<string, RepoConventionSummary>();
  const discoveryState: RefreshTargetsState = {
    discoveredRepos: Object.freeze([]),
    lastDiscoverySucceeded: false,
  };
  let lastSnapshots: readonly RepoSnapshotInput[] = Object.freeze([]);
  let lastConventions: readonly RepoConventionSummary[] = Object.freeze([]);
  let lastErrors: readonly CollectorErrorEntry[] = Object.freeze([]);
  let lastError: string | null = null;
  let lastWorktrees: WorktreeAuditReport | null = null;
  let lastMainRedDurationMs: number | null = null;
  let lastMainRedByRepo: readonly RepoMainRedBreakdown[] = Object.freeze([]);
  let cycleCount = 0;
  let timing: Partial<CollectorMetadata> = {};
  let activeLimits: CollectorErrorEntry[] = [];
  let activeCycleErrors: CollectorErrorEntry[] = [];
  let rollupHistory: readonly KpiRollup[] = Object.freeze([]);

  const sinceCutoffMs = parseSinceCutoff(options.since)?.ms ?? null;
  const telemetryCollector = createTelemetryCollector({
    client,
    nowMs,
    ...(options.since ? { since: options.since } : {}),
    ...(options.cacheFilePath !== undefined
      ? { cacheFilePath: options.cacheFilePath }
      : {}),
    ...(options.maxColdArtifactsPerRepo !== undefined
      ? { maxColdArtifactsPerRepo: options.maxColdArtifactsPerRepo }
      : {}),
    ...(options.maxArtifactPages !== undefined
      ? { maxArtifactPages: options.maxArtifactPages }
      : {}),
    onLimit: (repository, message) =>
      activeLimits.push({ repository, message }),
    onWarning: (repository, message) => {
      activeCycleErrors.push(
        Object.freeze({
          repository,
          message: scrubToken(message, resolved.token),
        }),
      );
    },
  });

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
  let stopped = false;

  async function runCycle(): Promise<MonitorDaemonState> {
    if (running) return getState();
    running = true;
    try {
      const nextCycle = cycleCount + 1;
      const observedAt = new Date(nowMs()).toISOString();
      const cycleErrors: CollectorErrorEntry[] = [];
      activeCycleErrors = cycleErrors;
      activeLimits = [];
      const { mark, finish } = startCollection(observedAt);

      const targets = await refreshMonitoredTargets({
        client,
        configProvider,
        ...(options.org ? { org: options.org } : {}),
        explicitRepos: options.repos,
        conventionByRepo,
        state: discoveryState,
        cycleCount: nextCycle,
        discoveryIntervalCycles,
        ...(options.discoveryConcurrency !== undefined
          ? { discoveryConcurrency: options.discoveryConcurrency }
          : {}),
        shouldLoadExplicitConfig:
          options.configProvider !== undefined ||
          options.fetchRepo === undefined,
        token: resolved.token,
        cycleErrors,
      });

      mark("Discovery");
      if (targets.length > 0) {
        const targetKeys = new Set(targets.map((t) => `${t.owner}/${t.repo}`));
        for (const key of conventionByRepo.keys()) {
          if (!targetKeys.has(key)) conventionByRepo.delete(key);
        }
      }
      const snapshots = await collectRepoSnapshotsBatch({
        targets,
        client,
        observedAt,
        concurrency: repoFetchConcurrency,
        conventionByRepo,
        snapshotByRepo,
        token: resolved.token,
        ...(options.fetchRepo ? { fetchRepo: options.fetchRepo } : {}),
        cycleErrors,
      });

      mark("Pull requests and issues");
      const fileTelemetryRecords =
        options.telemetryFile && existsSync(options.telemetryFile)
          ? filterRecordsSince(
              readJsonlRecords(options.telemetryFile),
              sinceCutoffMs,
            )
          : [];
      const telemetryRecords = enableLiveTelemetry
        ? await telemetryCollector.collectCycle({
            targets,
            snapshots,
            conventions: conventionByRepo,
            fileEvents: fileTelemetryRecords,
            observedAt,
          })
        : fileTelemetryRecords;

      mark("History");
      lastWorktrees = await auditCycle(
        { targets, cycleCount: nextCycle, observedAt },
        cycleErrors,
      );
      mark("Worktrees");
      cycleCount = nextCycle;
      lastSnapshots = Object.freeze(snapshots);
      lastConventions = Object.freeze(
        targets
          .map((t) => conventionByRepo.get(`${t.owner}/${t.repo}`))
          .filter((c): c is RepoConventionSummary => c !== undefined),
      );
      lastErrors = Object.freeze(cycleErrors);
      lastError = cycleErrors[0]?.message ?? null;
      statusReport = computeFleetStatus(snapshots, { observedAt });
      const mainRedBreakdown = computeMainRedBreakdown(
        telemetryRecords,
        observedAt,
      );
      lastMainRedDurationMs = mainRedBreakdown.mainRedDurationMs;
      lastMainRedByRepo = mainRedBreakdown.mainRedByRepo;
      bottlenecksReport = analyzeBottlenecks({
        events: telemetryRecords,
        repoSnapshots: snapshots,
        observedAt,
        mainRedDurationMs: lastMainRedDurationMs,
        mainRedByRepo: lastMainRedByRepo,
        ...(options.perfBudgetMs !== undefined
          ? { perfBudgetMs: options.perfBudgetMs }
          : {}),
      });
      traceReport = queryTraces(telemetryRecords, { observedAt });
      rollupHistory = Object.freeze(
        [...rollupHistory, bottlenecksReport.kpiRollup].slice(
          -MAX_HISTORY_ROLLUPS,
        ),
      );
      const completedAt = new Date(nowMs()).toISOString();
      const lastSuccessAt =
        cycleErrors.length || snapshots.some((s) => s.gaps?.length || s.stale)
          ? timing.lastSuccessAt
          : completedAt;
      timing = finish({
        completedAt,
        lastSuccessAt,
        sinceCutoffMs,
        cacheEntries: telemetryCollector.getArtifactCacheSize(),
        limits: activeLimits,
        records: telemetryRecords,
      });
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

  function recordError(error: unknown): string {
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
    return message;
  }

  function scheduleBackgroundCycle(): void {
    runCycle().catch((error: unknown) => {
      recordError(error);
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
      ...timing,
    });
    return Object.freeze({
      snapshots: lastSnapshots,
      status: statusReport,
      bottlenecks: bottlenecksReport,
      traces: traceReport,
      worktrees: lastWorktrees,
      budget: client.getBudgetState(),
      repoConventions: lastConventions,
      history: rollupHistory,
      collector,
      mainRedDurationMs: lastMainRedDurationMs,
      mainRedByRepo: lastMainRedByRepo,
      tokenSource: resolved.source,
      errors: lastErrors,
      lastError,
    });
  }

  async function start(): Promise<MonitorDaemonState> {
    stopped = false;
    await runCycle();
    if (stopped) return getState();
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
    stopped = true;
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
    recordError,
    start,
    stop,
    getState,
    getMemoryStats: () =>
      Object.freeze({
        etagCacheSize: client.getEtagCacheSize?.() ?? 0,
        etagCacheBytes: client.getEtagCacheBytes?.() ?? 0,
        artifactCacheSize: telemetryCollector.getArtifactCacheSize(),
        artifactCacheBytes: telemetryCollector.getArtifactCacheBytes(),
        snapshotCount: snapshotByRepo.size,
        conventionCount: conventionByRepo.size,
        historyLength: rollupHistory.length,
      }),
  });
}
