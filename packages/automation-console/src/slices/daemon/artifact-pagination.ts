/**
 * Paginated GitHub Actions telemetry artifact listing with bounded page depth,
 * ETag caching, and early stop on expired or pre-cutoff pages.
 */

import type { CachedArtifactEntry } from "./artifact-disk-cache.ts";
import { runWithConcurrency } from "./concurrency.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import { slimArtifactsResponse } from "./github-payload-slim.ts";
import { filterRecordsSince, isIsoAtOrAfterCutoff } from "./telemetry-since.ts";
import { parseTelemetryArtifactZip } from "./zip-extractor.ts";

export const ARTIFACTS_PER_PAGE = 100;
export const DEFAULT_MAX_ARTIFACT_PAGES = 10;
export const DEFAULT_MAX_COLD_ARTIFACTS_PER_REPO = 200;

export interface EligibleArtifactItem {
  readonly id: number;
  readonly art: Record<string, unknown>;
}

export interface FetchPaginatedArtifactsParams {
  readonly client: GitHubEtagClient;
  readonly owner: string;
  readonly repo: string;
  readonly repoKey: string;
  readonly cutoffMs: number | null;
  readonly maxColdArtifactsPerRepo: number;
  readonly maxArtifactPages: number;
  readonly onLimit?: (repository: string, message: string) => void;
  readonly onWarning?: (repository: string, message: string) => void;
}

export interface CollectRepoArtifactsParams
  extends FetchPaginatedArtifactsParams {
  readonly artifactConcurrency: number;
  readonly getCachedArtifact: (id: number) => CachedArtifactEntry | undefined;
  readonly setCachedArtifact: (id: number, entry: CachedArtifactEntry) => void;
  readonly allCachedEntries: () => Iterable<CachedArtifactEntry>;
  readonly diskCacheEnabled: boolean;
  readonly cacheTtlMs: number;
  readonly nowMs: () => number;
}

/**
 * Paginate `/repos/{owner}/{repo}/actions/artifacts?per_page=100&page=<n>` up to
 * `maxArtifactPages`, collecting non-expired `automation-telemetry-*` and `automation-otel-*`
 * artifacts at or after `cutoffMs` and stopping early when a page contains only
 * expired/older items or the cold-artifact cap is reached.
 */
export async function fetchPaginatedEligibleArtifacts(
  params: FetchPaginatedArtifactsParams,
): Promise<readonly EligibleArtifactItem[]> {
  const {
    client,
    owner,
    repo,
    repoKey,
    cutoffMs,
    maxColdArtifactsPerRepo,
    maxArtifactPages,
    onWarning,
  } = params;

  const eligible: EligibleArtifactItem[] = [];
  const seenIds = new Set<number>();
  const basePath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts`;

  for (let page = 1; page <= maxArtifactPages; page += 1) {
    let pageArtifacts: Record<string, unknown>[];
    let totalCount: number | null = null;
    try {
      const res = await client.getJson<{
        total_count?: number;
        artifacts?: Record<string, unknown>[];
      }>(`${basePath}?per_page=${ARTIFACTS_PER_PAGE}&page=${page}`, {
        project: slimArtifactsResponse,
      });
      pageArtifacts = Array.isArray(res.data?.artifacts)
        ? res.data.artifacts
        : [];
      if (
        typeof res.data?.total_count === "number" &&
        Number.isFinite(res.data.total_count)
      ) {
        totalCount = res.data.total_count;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("HTTP 404") && !msg.includes("HTTP 403")) {
        onWarning?.(repoKey, `actions artifacts fetch failed: ${msg}`);
      }
      break;
    }

    if (pageArtifacts.length === 0) break;

    let hasFreshNonExpiredOnPage = false;
    for (const art of pageArtifacts) {
      if (typeof art?.expired === "boolean" && art.expired) continue;
      if (
        cutoffMs !== null &&
        !isIsoAtOrAfterCutoff(
          art?.updated_at || art?.created_at || "",
          cutoffMs,
        )
      ) {
        continue;
      }
      hasFreshNonExpiredOnPage = true;
      const id = typeof art?.id === "number" ? art.id : null;
      const name = typeof art?.name === "string" ? art.name : "";
      if (
        id === null ||
        seenIds.has(id) ||
        (!name.startsWith("automation-telemetry-") &&
          !name.startsWith("automation-otel-"))
      ) {
        continue;
      }
      seenIds.add(id);
      eligible.push({ id, art });
      if (eligible.length >= maxColdArtifactsPerRepo) {
        params.onLimit?.(
          repoKey,
          `Artifacts · ${eligible.length} matching entries reached the download limit`,
        );
        return eligible;
      }
    }

    if (!hasFreshNonExpiredOnPage) break;
    if (pageArtifacts.length < ARTIFACTS_PER_PAGE) break;
    if (totalCount !== null && page * ARTIFACTS_PER_PAGE >= totalCount) break;
    if (page === maxArtifactPages)
      params.onLimit?.(repoKey, `Artifacts · ${page} pages searched`);
  }

  return eligible;
}

async function downloadSingleArtifact(
  params: CollectRepoArtifactsParams,
  art: Record<string, unknown>,
  id: number,
): Promise<CachedArtifactEntry | null> {
  const { client, owner, repo, repoKey, nowMs, setCachedArtifact, onWarning } =
    params;
  try {
    const zipBytes = await client.downloadBinary?.(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${id}/zip`,
    );
    if (!zipBytes) return null;
    const parsed = parseTelemetryArtifactZip(zipBytes, art, repoKey);
    const entry: CachedArtifactEntry = Object.freeze({
      id,
      repository: repoKey,
      cachedAtMs: nowMs(),
      records: parsed.records,
      spanRunIds: parsed.spanRunIds,
      laneOutcomeRunIds: parsed.laneOutcomeRunIds,
    });
    setCachedArtifact(id, entry);
    return entry;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("HTTP 404") || msg.includes("HTTP 410")) {
      setCachedArtifact(
        id,
        Object.freeze({
          id,
          repository: repoKey,
          cachedAtMs: nowMs(),
          records: Object.freeze([]),
          spanRunIds: Object.freeze([]),
          laneOutcomeRunIds: Object.freeze([]),
        }),
      );
    } else if (!msg.includes("HTTP 403")) {
      onWarning?.(repoKey, `artifact ${id} download failed: ${msg}`);
    }
    return null;
  }
}

/**
 * Collect, download, cache, and filter telemetry artifact records for one repository,
 * preserving rolling-window disk-cached records across restarts.
 */
export async function collectRepoArtifactsBatch(
  params: CollectRepoArtifactsParams,
): Promise<{
  readonly records: Record<string, unknown>[];
  readonly spanRunIds: Set<string>;
  readonly laneOutcomeRunIds: Set<string>;
}> {
  const {
    client,
    repoKey,
    cutoffMs,
    artifactConcurrency,
    getCachedArtifact,
    allCachedEntries,
    diskCacheEnabled,
    cacheTtlMs,
    nowMs,
  } = params;
  const records: Record<string, unknown>[] = [];
  const spanRunIds = new Set<string>();
  const laneOutcomeRunIds = new Set<string>();

  const eligible = await fetchPaginatedEligibleArtifacts(params);
  const resolvedById = new Map<number, CachedArtifactEntry>();
  const unseen: EligibleArtifactItem[] = [];
  for (const item of eligible) {
    const cached = getCachedArtifact(item.id);
    if (cached) {
      resolvedById.set(item.id, cached);
    } else if (client.hasToken && typeof client.downloadBinary === "function") {
      unseen.push(item);
    }
  }

  if (unseen.length > 0) {
    const downloaded = await runWithConcurrency(
      unseen,
      artifactConcurrency,
      async (item) => ({
        id: item.id,
        entry: await downloadSingleArtifact(params, item.art, item.id),
      }),
    );
    for (const item of downloaded) {
      if (item.entry) resolvedById.set(item.id, item.entry);
    }
  }

  const emittedIds = new Set<number>();
  const appendEntry = (entry: CachedArtifactEntry): void => {
    const filteredRecords = filterRecordsSince(entry.records, cutoffMs);
    records.push(...filteredRecords);
    if (filteredRecords.length > 0 || cutoffMs === null) {
      for (const rid of entry.spanRunIds) spanRunIds.add(rid);
      for (const rid of entry.laneOutcomeRunIds) laneOutcomeRunIds.add(rid);
    }
  };

  for (const item of eligible) {
    const entry = resolvedById.get(item.id);
    if (!entry) continue;
    emittedIds.add(item.id);
    appendEntry(entry);
  }

  if (diskCacheEnabled) {
    const now = nowMs();
    for (const entry of allCachedEntries()) {
      if (entry.repository !== repoKey || emittedIds.has(entry.id)) continue;
      if (now - entry.cachedAtMs > cacheTtlMs) continue;
      if (entry.records.length === 0) continue;
      emittedIds.add(entry.id);
      appendEntry(entry);
    }
  }

  return { records, spanRunIds, laneOutcomeRunIds };
}
