/**
 * Live GitHub Actions workflow runs, paginated OTel artifact ZIPs, bounded on-disk
 * artifact cache, merged PR lead times, open PR CI-hold churn, and WIP concurrency
 * collector for `slices/daemon`.
 */

import type {
  MonitoredRepoConfig,
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import {
  ARTIFACT_CACHE_TTL_MS,
  type CachedArtifactEntry,
  loadArtifactDiskCache,
  MAX_ARTIFACT_CACHE_SIZE,
  saveArtifactDiskCache,
} from "./artifact-disk-cache.ts";
import {
  collectRepoArtifactsBatch,
  DEFAULT_MAX_ARTIFACT_PAGES,
  DEFAULT_MAX_COLD_ARTIFACTS_PER_REPO,
} from "./artifact-pagination.ts";
import {
  collectCoveredCiHoldKeys,
  enrichArtifactRecordsWithRunTiming,
} from "./artifact-timing.ts";
import { runWithConcurrency } from "./concurrency.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import {
  buildSnapshotPrCiHoldEvents,
  mapClosedPrsToEvents,
  mapWorkflowRunsToEvents,
} from "./telemetry-mappers.ts";
import {
  filterMergedPrsSince,
  filterRecordsSince,
  parseSinceCutoff,
} from "./telemetry-since.ts";
import { collectRepoWorkflowRunsWithTiming } from "./telemetry-workflow-runs.ts";

const MAX_CONCURRENCY_HISTORY = 24;
const DEFAULT_REPO_CONCURRENCY = 4;
const DEFAULT_ARTIFACT_CONCURRENCY = 4;

export interface TelemetryCollectorOptions {
  readonly client: GitHubEtagClient;
  readonly maxArtifactCacheSize?: number;
  readonly repoConcurrency?: number;
  readonly artifactConcurrency?: number;
  readonly maxColdArtifactsPerRepo?: number;
  readonly maxArtifactPages?: number;
  readonly cacheFilePath?: string | null;
  readonly artifactCacheTtlMs?: number;
  readonly nowMs?: () => number;
  readonly since?: string;
  readonly onWarning?: (repository: string, message: string) => void;
}

export interface CollectCycleInput {
  readonly targets: readonly MonitoredRepoConfig[];
  readonly snapshots: readonly RepoSnapshotInput[];
  readonly conventions?: ReadonlyMap<string, RepoConventionSummary>;
  readonly fileEvents?: readonly Record<string, unknown>[];
  readonly observedAt: string;
  readonly since?: string;
}

export interface TelemetryCollector {
  readonly collectCycle: (
    input: CollectCycleInput,
  ) => Promise<readonly Record<string, unknown>[]>;
  readonly getArtifactCacheSize: () => number;
}

export {
  buildSnapshotPrCiHoldEvents,
  mapClosedPrsToEvents,
  mapWorkflowRunsToEvents,
};

/**
 * Create a live GitHub telemetry collector with ETag caching, bounded concurrency,
 * paginated artifact discovery, optional on-disk JSONL persistence, `since` cutover
 * filtering, and dedicated Intake/Dossier workflow stage coverage.
 */
export function createTelemetryCollector(
  options: TelemetryCollectorOptions,
): TelemetryCollector {
  const { client, onWarning } = options;
  const nowMs = options.nowMs ?? Date.now;
  const defaultCutoff = parseSinceCutoff(options.since);
  const maxCacheSize = Math.max(
    1,
    options.maxArtifactCacheSize ?? MAX_ARTIFACT_CACHE_SIZE,
  );
  const cacheTtlMs = Math.max(
    1,
    options.artifactCacheTtlMs ?? ARTIFACT_CACHE_TTL_MS,
  );
  const cacheFilePath =
    typeof options.cacheFilePath === "string" &&
    options.cacheFilePath.trim() !== ""
      ? options.cacheFilePath.trim()
      : null;
  const repoConcurrency = Math.max(
    1,
    options.repoConcurrency ?? DEFAULT_REPO_CONCURRENCY,
  );
  const artifactConcurrency = Math.max(
    1,
    options.artifactConcurrency ?? DEFAULT_ARTIFACT_CONCURRENCY,
  );
  const maxColdArtifactsPerRepo = Math.max(
    1,
    options.maxColdArtifactsPerRepo ?? DEFAULT_MAX_COLD_ARTIFACTS_PER_REPO,
  );
  const maxArtifactPages = Math.max(
    1,
    options.maxArtifactPages ?? DEFAULT_MAX_ARTIFACT_PAGES,
  );
  const artifactCache = new Map<number, CachedArtifactEntry>();
  const concurrencyHistory: Record<string, unknown>[] = [];
  let cacheDirty = false;

  if (cacheFilePath !== null) {
    const hydrated = loadArtifactDiskCache({
      filePath: cacheFilePath,
      maxEntries: maxCacheSize,
      ttlMs: cacheTtlMs,
      nowMs,
      ...(onWarning ? { onWarning } : {}),
    });
    for (const entry of hydrated) {
      artifactCache.set(entry.id, entry);
    }
  }

  function getCachedArtifact(id: number): CachedArtifactEntry | undefined {
    const hit = artifactCache.get(id);
    if (!hit) return undefined;
    if (cacheFilePath !== null && nowMs() - hit.cachedAtMs > cacheTtlMs) {
      artifactCache.delete(id);
      cacheDirty = true;
      return undefined;
    }
    artifactCache.delete(id);
    artifactCache.set(id, hit);
    return hit;
  }

  function setCachedArtifact(id: number, entry: CachedArtifactEntry): void {
    if (artifactCache.has(id)) artifactCache.delete(id);
    artifactCache.set(id, entry);
    while (artifactCache.size > maxCacheSize) {
      const oldestKey = artifactCache.keys().next().value;
      if (oldestKey === undefined) break;
      artifactCache.delete(oldestKey);
    }
    if (entry.records.length > 0) {
      cacheDirty = true;
    }
  }

  async function collectRepoClosedPrs(
    owner: string,
    repo: string,
    repoKey: string,
    cutoffMs: number | null,
  ): Promise<Record<string, unknown>[]> {
    try {
      const res = await client.getJson<Record<string, unknown>[]>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
      );
      const rawPulls = Array.isArray(res.data) ? res.data : [];
      return mapClosedPrsToEvents(
        filterMergedPrsSince(rawPulls, cutoffMs),
        repoKey,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("HTTP 404")) {
        onWarning?.(repoKey, `closed PRs fetch failed: ${msg}`);
      }
      return [];
    }
  }

  async function collectCycle(
    input: CollectCycleInput,
  ): Promise<readonly Record<string, unknown>[]> {
    const cutoff =
      input.since !== undefined ? parseSinceCutoff(input.since) : defaultCutoff;
    const cutoffMs = cutoff?.ms ?? null;
    const combined: Record<string, unknown>[] = [
      ...filterRecordsSince(input.fileEvents ?? [], cutoffMs),
    ];
    const snapshotByRepo = new Map<string, RepoSnapshotInput>();
    for (const snap of input.snapshots) {
      snapshotByRepo.set(`${snap.owner}/${snap.repo}`, snap);
    }

    const perRepoRecords = await runWithConcurrency(
      input.targets,
      repoConcurrency,
      async (target) => {
        const repoKey = `${target.owner}/${target.repo}`;
        const snapshot = snapshotByRepo.get(repoKey);
        const convention =
          input.conventions?.get(repoKey) ?? snapshot?.convention;

        const [artifactData, prEvents] = await Promise.all([
          collectRepoArtifactsBatch({
            client,
            owner: target.owner,
            repo: target.repo,
            repoKey,
            cutoffMs,
            maxColdArtifactsPerRepo,
            maxArtifactPages,
            artifactConcurrency,
            getCachedArtifact,
            setCachedArtifact,
            allCachedEntries: () => artifactCache.values(),
            diskCacheEnabled: cacheFilePath !== null,
            cacheTtlMs,
            nowMs,
            ...(onWarning ? { onWarning } : {}),
          }),
          collectRepoClosedPrs(target.owner, target.repo, repoKey, cutoffMs),
        ]);

        const { events: runEvents, runTimingById } =
          await collectRepoWorkflowRunsWithTiming({
            client,
            owner: target.owner,
            repo: target.repo,
            repoKey,
            ...(target.defaultBranch
              ? { defaultBranch: target.defaultBranch }
              : {}),
            ...(snapshot ? { snapshot } : {}),
            ...(convention ? { convention } : {}),
            artifactSpanRunIds: artifactData.spanRunIds,
            artifactLaneOutcomeRunIds: artifactData.laneOutcomeRunIds,
            observedAt: input.observedAt,
            ...(cutoff ? { since: cutoff.iso } : {}),
            ...(onWarning ? { onWarning } : {}),
          });

        const enrichedArtifacts = enrichArtifactRecordsWithRunTiming(
          artifactData.records,
          runTimingById,
        );
        return [...enrichedArtifacts, ...runEvents, ...prEvents];
      },
    );

    for (const batch of perRepoRecords) {
      combined.push(...batch);
    }

    if (cacheFilePath !== null && cacheDirty) {
      cacheDirty = false;
      saveArtifactDiskCache({
        filePath: cacheFilePath,
        entries: [...artifactCache.values()],
        maxEntries: maxCacheSize,
        ttlMs: cacheTtlMs,
        nowMs,
        ...(onWarning ? { onWarning } : {}),
      });
    }

    const coveredCiHoldKeys = collectCoveredCiHoldKeys(combined);
    if (input.snapshots.length > 0) {
      combined.push(
        ...buildSnapshotPrCiHoldEvents(
          input.snapshots,
          input.observedAt,
          coveredCiHoldKeys,
        ),
      );

      const activeSlots = input.snapshots.reduce(
        (sum, s) => sum + (s.activeWipSlots ?? s.prs.length),
        0,
      );
      const maxConcurrent = input.snapshots.reduce(
        (sum, s) => sum + (s.maxConcurrent ?? 4),
        0,
      );
      concurrencyHistory.push(
        Object.freeze({
          kind: "concurrency-sample",
          activeSlots,
          maxConcurrent: Math.max(1, maxConcurrent),
          recordedAt: input.observedAt,
        }),
      );
      if (concurrencyHistory.length > MAX_CONCURRENCY_HISTORY) {
        concurrencyHistory.shift();
      }
      combined.push(...concurrencyHistory);
    }

    return Object.freeze(combined);
  }

  return Object.freeze({
    collectCycle,
    getArtifactCacheSize: () => artifactCache.size,
  });
}
