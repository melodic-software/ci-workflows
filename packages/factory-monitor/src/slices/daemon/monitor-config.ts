/**
 * JSON monitor configuration loader for `slices/daemon`.
 * Never accepts executable commands (like `tokenCmd`) from config files.
 */

import { existsSync, readFileSync } from "node:fs";
import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  CollectorErrorEntry,
  CollectorMetadata,
  FleetStatusReport,
  MonitoredRepoConfig,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  RepoSnapshotInput,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import type { RepoConfigProvider } from "./repo-config-provider.ts";

export interface MonitorDaemonOptions {
  readonly repos: readonly MonitoredRepoConfig[];
  readonly org?: string;
  readonly telemetryFile?: string;
  readonly pollIntervalMs?: number;
  readonly perfBudgetMs?: number;
  /** Configured on/off default; an app override persisted in `settingsFilePath` wins. */
  readonly enabled?: boolean;
  /** Skip or refuse GitHub requests while a pool's remaining budget is below this count. */
  readonly budgetReserve?: number;
  /** Defaults to `settings.json` beside `cacheFilePath`; `null` keeps app overrides in memory. */
  readonly settingsFilePath?: string | null;
  /** Defaults to `etag-cache.json` beside `cacheFilePath`; `null` keeps the cache in memory. */
  readonly etagCacheFilePath?: string | null;
  /** Receives one structured line per cycle, skip, failure, and settings change. */
  readonly log?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly token?: string | null;
  readonly tokenCmd?: string;
  readonly configProvider?: RepoConfigProvider;
  readonly discoveryConcurrency?: number;
  readonly repoFetchConcurrency?: number;
  readonly discoveryIntervalCycles?: number;
  readonly reposRoot?: string;
  readonly staleDays?: number;
  readonly worktreeAuditIntervalCycles?: number;
  readonly runGit?: (cwd: string, args: readonly string[]) => string;
  readonly resolveGhqRoot?: () => string | null;
  readonly enableLiveTelemetry?: boolean;
  readonly cacheFilePath?: string | null;
  readonly maxColdArtifactsPerRepo?: number;
  readonly maxArtifactPages?: number;
  readonly since?: string;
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
  readonly worktrees: WorktreeAuditReport | null;
  readonly budget: RateLimitBudgetState;
  readonly repoConventions: readonly RepoConventionSummary[];
  readonly history: readonly KpiRollup[];
  readonly collector: CollectorMetadata;
  readonly mainRedDurationMs: number | null;
  readonly mainRedByRepo: readonly RepoMainRedBreakdown[];
  readonly tokenSource: string;
  readonly errors: readonly CollectorErrorEntry[];
  readonly lastError: string | null;
}

export interface LoadedMonitorConfig {
  readonly org?: string;
  readonly repositories: readonly MonitoredRepoConfig[];
  readonly pollIntervalMs?: number;
  readonly enabled?: boolean;
  readonly budgetReserve?: number;
  readonly since?: string;
}

/**
 * Load monitor configuration JSON
 * (`{ org?, repositories?, pollIntervalMs?, enabled?, budgetReserve?, since? }`).
 */
export function loadMonitorConfig(configPath?: string): LoadedMonitorConfig {
  if (!configPath || !existsSync(configPath)) {
    return Object.freeze({ repositories: Object.freeze([]) });
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<
    string,
    unknown
  >;
  if (raw && typeof raw === "object" && "tokenCmd" in raw) {
    throw new RangeError(
      "tokenCmd is not allowed in monitor config files; pass --token-cmd on the CLI",
    );
  }
  const repositories: MonitoredRepoConfig[] = [];
  if (Array.isArray(raw?.repositories)) {
    for (const entry of raw.repositories as Record<string, unknown>[]) {
      if (
        entry &&
        typeof entry.owner === "string" &&
        typeof entry.repo === "string" &&
        entry.owner.trim() !== "" &&
        entry.repo.trim() !== ""
      ) {
        repositories.push(
          Object.freeze({
            owner: entry.owner.trim(),
            repo: entry.repo.trim(),
            ...(typeof entry.configPath === "string"
              ? { configPath: entry.configPath }
              : {}),
            ...(typeof entry.defaultBranch === "string"
              ? { defaultBranch: entry.defaultBranch }
              : {}),
            ...(typeof entry.maxConcurrent === "number"
              ? { maxConcurrent: entry.maxConcurrent }
              : {}),
          }),
        );
      }
    }
  }
  const org =
    typeof raw?.org === "string" && raw.org.trim() !== ""
      ? raw.org.trim()
      : undefined;
  const pollIntervalMs =
    typeof raw?.pollIntervalMs === "number" &&
    Number.isFinite(raw.pollIntervalMs)
      ? raw.pollIntervalMs
      : undefined;
  const budgetReserve =
    typeof raw?.budgetReserve === "number" &&
    Number.isInteger(raw.budgetReserve) &&
    raw.budgetReserve >= 0
      ? raw.budgetReserve
      : undefined;
  const since =
    typeof raw?.since === "string" && raw.since.trim() !== ""
      ? raw.since.trim()
      : undefined;
  if (since !== undefined && !Number.isFinite(Date.parse(since))) {
    throw new RangeError(
      `Invalid since cutover timestamp in monitor config: "${since}"`,
    );
  }

  return Object.freeze({
    ...(org ? { org } : {}),
    repositories: Object.freeze(repositories),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(typeof raw?.enabled === "boolean" ? { enabled: raw.enabled } : {}),
    ...(budgetReserve !== undefined ? { budgetReserve } : {}),
    ...(since ? { since } : {}),
  });
}

/**
 * Load multi-repo monitor configuration from a JSON file.
 */
export function loadMonitoredRepos(
  configPath?: string,
): readonly MonitoredRepoConfig[] {
  return loadMonitorConfig(configPath).repositories;
}
