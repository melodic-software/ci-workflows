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
  MAX_ARTIFACT_CACHE_ENTRIES_PER_REPO,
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
import { slimClosedPulls } from "./github-payload-slim.ts";
import { estimateJsonBytes } from "./lru-cache.ts";
import { createRepoPartitionedCache } from "./repo-partitioned-cache.ts";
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
const DEFAULT_MAX_ARTIFACT_CACHE_BYTES = 16 * 1024 * 1024;

export interface TelemetryCollectorOptions {
  readonly client: GitHubEtagClient;
  readonly maxArtifactCacheSize?: number;
  readonly maxArtifactCacheEntriesPerRepo?: number;
  readonly maxArtifactCacheBytes?: number;
  readonly repoConcurrency?: number;
  readonly artifactConcurrency?: number;
  readonly maxColdArtifactsPerRepo?: number;
  readonly maxArtifactPages?: number;
  readonly cacheFilePath?: string | null;
  readonly artifactCacheTtlMs?: number;
  readonly nowMs?: () => number;
  readonly since?: string;
  readonly onLimit?: (repository: string, message: string) => void;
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
  readonly getArtifactCacheBytes: () => number;
}

export {
  buildSnapshotPrCiHoldEvents,
  mapClosedPrsToEvents,
  mapWorkflowRunsToEvents,
};

function distinctOutcomes(records: Record<string, unknown>[]) {
  const seen = new Set<string>();
  return records.filter((r) => {
    if (r.kind !== "lane-outcome" || !r.repository || !r.runId || !r.spanId)
      return true;
    const key = JSON.stringify([
      r.repository,
      r.runId,
      r.runAttempt,
      r.lane,
      r.legId,
      r.spanId,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Create a live GitHub telemetry collector with ETag caching, bounded concurrency,
 * paginated artifact discovery, optional on-disk JSONL persistence, `since` cutover
 * filtering, and dedicated Intake/Dossier workflow stage coverage.
 */
export function createTelemetryCollector(
  options: TelemetryCollectorOptions,
): TelemetryCollector {
  const { client, onWarning, onLimit } = options;
  const nowMs = options.nowMs ?? Date.now;
  const defaultCutoff = parseSinceCutoff(options.since);
  const maxCacheSize = Math.max(
    1,
    options.maxArtifactCacheSize ?? MAX_ARTIFACT_CACHE_SIZE,
  );
  const rawMaxCacheBytes = options.maxArtifactCacheBytes;
  const maxCacheBytes =
    typeof rawMaxCacheBytes === "number" && Number.isFinite(rawMaxCacheBytes)
      ? Math.max(1024, Math.trunc(rawMaxCacheBytes))
      : DEFAULT_MAX_ARTIFACT_CACHE_BYTES;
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
  const artifactCache = createRepoPartitionedCache<number, CachedArtifactEntry>(
    {
      maxEntries: maxCacheSize,
      maxEntriesPerRepo: Math.max(
        maxColdArtifactsPerRepo,
        options.maxArtifactCacheEntriesPerRepo ??
          MAX_ARTIFACT_CACHE_ENTRIES_PER_REPO,
      ),
      maxBytes: maxCacheBytes,
    },
  );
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
      artifactCache.set(entry.id, entry, estimateJsonBytes(entry));
    }
  }

  function purgeExpiredArtifacts(): void {
    const now = nowMs();
    const expiredIds: number[] = [];
    for (const [id, entry] of artifactCache.entries()) {
      if (now - entry.cachedAtMs > cacheTtlMs) {
        expiredIds.push(id);
      }
    }
    for (const id of expiredIds) {
      artifactCache.delete(id);
      cacheDirty = true;
    }
  }

  function getCachedArtifact(id: number): CachedArtifactEntry | undefined {
    const hit = artifactCache.get(id);
    if (!hit) return undefined;
    if (nowMs() - hit.cachedAtMs > cacheTtlMs) {
      artifactCache.delete(id);
      cacheDirty = true;
      return undefined;
    }
    return hit;
  }

  function setCachedArtifact(id: number, entry: CachedArtifactEntry): void {
    const stored = artifactCache.set(id, entry, estimateJsonBytes(entry));
    if (stored && entry.records.length > 0) {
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
        { project: slimClosedPulls },
      );
      const rawPulls = Array.isArray(res.data) ? res.data : [];
      if (
        res.hasNextPage ||
        (res.hasNextPage === undefined && rawPulls.length >= 30)
      )
        onLimit?.(repoKey, `Closed PRs · ${rawPulls.length} latest updates`);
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
    purgeExpiredArtifacts();
    const cachedByRepo = new Map<string, CachedArtifactEntry[]>();
    if (cacheFilePath !== null) {
      for (const [, entry] of artifactCache.entries()) {
        let bucket = cachedByRepo.get(entry.repository);
        if (!bucket) {
          bucket = [];
          cachedByRepo.set(entry.repository, bucket);
        }
        bucket.push(entry);
      }
    }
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
            allCachedEntries: () => cachedByRepo.get(repoKey) ?? [],
            diskCacheEnabled: cacheFilePath !== null,
            cacheTtlMs,
            nowMs,
            ...(onWarning ? { onWarning } : {}),
            ...(onLimit ? { onLimit } : {}),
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
            ...(onLimit ? { onLimit } : {}),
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
        entries: [...artifactCache.entries()].map(([, entry]) => entry),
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

    return Object.freeze(distinctOutcomes(combined));
  }

  return Object.freeze({
    collectCycle,
    getArtifactCacheSize: () => artifactCache.size(),
    getArtifactCacheBytes: () => artifactCache.bytes(),
  });
}
