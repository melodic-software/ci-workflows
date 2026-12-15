import { EventEmitter } from "node:events";
import { existsSync, watch } from "node:fs";
import { readJsonlRecords } from "@melodic-software/automation-core";
import type { KpiRollup } from "../../shared/kpi-types.ts";
import type {
  CollectorErrorEntry,
  CollectorMetadata,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  RepoSnapshotInput,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { resolveSiblingStatePath } from "./artifact-disk-cache.ts";
import {
  type CollectionSettingsUpdate,
  createCollectionControl,
  formatCycleLog,
  formatLogLine,
} from "./collection-control.ts";
import { startCollection } from "./collection-time.ts";
import { buildCycleReports, buildInitialReports } from "./cycle-reports.ts";
import { createGitHubEtagClient } from "./github-etag-client.ts";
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
import { createTelemetryCollector } from "./telemetry-collector.ts";
import { filterRecordsSince, parseSinceCutoff } from "./telemetry-since.ts";
import { resolveGitHubToken, scrubToken } from "./token-provider.ts";
import { createWorktreeCycle } from "./worktree-cycle.ts";

export const DEFAULT_BUDGET_RESERVE = 2000;
const DEFAULT_DISCOVERY_INTERVAL_CYCLES = 5;
const DEFAULT_REPO_FETCH_CONCURRENCY = 4;

/** Run bounded read-only collection cycles and publish the resulting snapshots. */
export function createMonitorDaemon(options: MonitorDaemonOptions) {
  const events = new EventEmitter();
  const nowMs = options.nowMs ?? Date.now;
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
  let activeLimits: CollectorErrorEntry[] = [];
  let activeCycleErrors: CollectorErrorEntry[] = [];
  const warn = (repository: string, message: string) => {
    activeCycleErrors.push(
      Object.freeze({
        repository,
        message: scrubToken(message, resolved.token),
      }),
    );
  };
  const budgetReserve = options.budgetReserve ?? DEFAULT_BUDGET_RESERVE;
  const client = createGitHubEtagClient({
    token: resolved.token,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    nowMs,
    budgetReserve,
    etagCacheFilePath: resolveSiblingStatePath(
      options.cacheFilePath,
      options.etagCacheFilePath,
      "etag-cache.json",
    ),
    onWarning: warn,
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
    onWarning: warn,
  });

  const initial = buildInitialReports(
    new Date(nowMs()).toISOString(),
    options.perfBudgetMs,
  );
  let statusReport = initial.status;
  let bottlenecksReport = initial.bottlenecks;
  let traceReport = initial.traces;

  let watcher: ReturnType<typeof watch> | null = null;
  let running = false;
  const control = createCollectionControl({
    enabled: options.enabled,
    pollIntervalMs: options.pollIntervalMs,
    budgetReserve,
    settingsFilePath: resolveSiblingStatePath(
      options.cacheFilePath,
      options.settingsFilePath,
      "settings.json",
    ),
    getReserveBreach: () => client.getReserveBreach?.() ?? null,
    runCycle,
    onError: recordError,
    log: options.log,
    nowMs,
  });

  async function runCycle(): Promise<MonitorDaemonState> {
    if (running) return getState();
    running = true;
    try {
      const budgetBefore = client.getBudgetState();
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
              await readJsonlRecords<Record<string, unknown>>(
                options.telemetryFile,
              ),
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
      client.persistEtagCache?.();
      cycleCount = nextCycle;
      lastSnapshots = Object.freeze(snapshots);
      lastConventions = Object.freeze(
        targets
          .map((t) => conventionByRepo.get(`${t.owner}/${t.repo}`))
          .filter((c): c is RepoConventionSummary => c !== undefined),
      );
      lastErrors = Object.freeze(cycleErrors);
      lastError = cycleErrors[0]?.message ?? null;
      const reports = buildCycleReports({
        snapshots,
        records: telemetryRecords,
        observedAt,
        history: rollupHistory,
        ...(options.perfBudgetMs !== undefined
          ? { perfBudgetMs: options.perfBudgetMs }
          : {}),
      });
      statusReport = reports.status;
      lastMainRedDurationMs = reports.mainRed.mainRedDurationMs;
      lastMainRedByRepo = reports.mainRed.mainRedByRepo;
      bottlenecksReport = reports.bottlenecks;
      traceReport = reports.traces;
      rollupHistory = reports.history;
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
      options.log?.(
        formatCycleLog({
          cycle: cycleCount,
          errors: cycleErrors.length,
          durationMs: timing.durationsMs?.Total ?? null,
          pollIntervalMs: control.settings().pollIntervalMs,
          before: budgetBefore,
          after: client.getBudgetState(),
          pools: client.getPoolBudgets?.() ?? [],
        }),
      );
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
      activeCycleErrors = [];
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
    options.log?.(
      formatLogLine("cycle", {
        outcome: "failed",
        error: JSON.stringify(message),
      }),
    );
    events.emit("cycle-error", {
      message,
      errors: lastErrors,
      observedAt: new Date(nowMs()).toISOString(),
    });
    return message;
  }

  function getState(): MonitorDaemonState {
    const collection = control.describe();
    const collector: CollectorMetadata = Object.freeze({
      discoveryMode: options.org ? "org" : "configured",
      ...(options.org ? { org: options.org } : {}),
      pollIntervalMs: collection.pollIntervalMs,
      collection,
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
    await control.start();
    if (!control.isStarted()) return getState();
    if (options.telemetryFile && existsSync(options.telemetryFile)) {
      watcher = watch(options.telemetryFile, control.wake);
    }
    events.on("wake", control.wake);
    return getState();
  }

  function triggerEvent(reason = "external-event"): void {
    events.emit("wake", reason);
  }

  /** Apply and persist an app change to the on/off switch or poll interval. */
  function updateSettings(
    change: CollectionSettingsUpdate,
  ): MonitorDaemonState {
    control.update(change);
    return getState();
  }

  function stop(): void {
    control.stop();
    if (watcher) {
      watcher.close();
      watcher = null;
    }
    client.persistEtagCache?.();
    events.removeAllListeners();
  }

  return Object.freeze({
    events,
    runCycle,
    triggerEvent,
    updateSettings,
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
