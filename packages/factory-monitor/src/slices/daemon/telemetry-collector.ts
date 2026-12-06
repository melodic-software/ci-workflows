/**
 * Live GitHub Actions workflow runs, OTel artifact ZIPs, merged PR lead times,
 * open PR CI-hold churn, and WIP concurrency collector for `slices/daemon`.
 */

import type {
  MonitoredRepoConfig,
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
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
  isIsoAtOrAfterCutoff,
  parseSinceCutoff,
} from "./telemetry-since.ts";
import { collectRepoWorkflowRuns } from "./telemetry-workflow-runs.ts";
import { parseTelemetryArtifactZip } from "./zip-extractor.ts";

const MAX_ARTIFACT_CACHE_SIZE = 400;
const MAX_CONCURRENCY_HISTORY = 24;
const DEFAULT_REPO_CONCURRENCY = 4;
const DEFAULT_ARTIFACT_CONCURRENCY = 4;
const DEFAULT_MAX_COLD_ARTIFACTS_PER_REPO = 20;

interface CachedArtifact {
  readonly records: readonly Record<string, unknown>[];
  readonly spanRunIds: readonly string[];
  readonly laneOutcomeRunIds: readonly string[];
}

export interface TelemetryCollectorOptions {
  readonly client: GitHubEtagClient;
  readonly maxArtifactCacheSize?: number;
  readonly repoConcurrency?: number;
  readonly artifactConcurrency?: number;
  readonly maxColdArtifactsPerRepo?: number;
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
 * cold-start artifact capping, optional `since` cutover filtering, and dedicated
 * Intake/Dossier workflow stage coverage.
 */
export function createTelemetryCollector(
  options: TelemetryCollectorOptions,
): TelemetryCollector {
  const { client, onWarning } = options;
  const defaultCutoff = parseSinceCutoff(options.since);
  const maxCacheSize = Math.max(
    1,
    options.maxArtifactCacheSize ?? MAX_ARTIFACT_CACHE_SIZE,
  );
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
  const artifactCache = new Map<number, CachedArtifact>();
  const concurrencyHistory: Record<string, unknown>[] = [];

  function getCachedArtifact(id: number): CachedArtifact | undefined {
    const hit = artifactCache.get(id);
    if (!hit) return undefined;
    artifactCache.delete(id);
    artifactCache.set(id, hit);
    return hit;
  }

  function setCachedArtifact(id: number, entry: CachedArtifact): void {
    if (artifactCache.has(id)) artifactCache.delete(id);
    artifactCache.set(id, entry);
    while (artifactCache.size > maxCacheSize) {
      const oldestKey = artifactCache.keys().next().value;
      if (oldestKey === undefined) break;
      artifactCache.delete(oldestKey);
    }
  }

  async function downloadSingleArtifact(
    owner: string,
    repo: string,
    repoKey: string,
    art: Record<string, unknown>,
    id: number,
  ): Promise<CachedArtifact | null> {
    try {
      const zipBytes = await client.downloadBinary?.(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${id}/zip`,
      );
      if (!zipBytes) return null;
      const parsed = parseTelemetryArtifactZip(zipBytes, art, repoKey);
      setCachedArtifact(id, parsed);
      return parsed;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("HTTP 404") || msg.includes("HTTP 410")) {
        setCachedArtifact(
          id,
          Object.freeze({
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

  async function collectRepoArtifacts(
    owner: string,
    repo: string,
    repoKey: string,
    cutoffMs: number | null,
  ): Promise<{
    readonly records: Record<string, unknown>[];
    readonly spanRunIds: Set<string>;
    readonly laneOutcomeRunIds: Set<string>;
  }> {
    const records: Record<string, unknown>[] = [];
    const spanRunIds = new Set<string>();
    const laneOutcomeRunIds = new Set<string>();

    let rawArtifacts: Record<string, unknown>[] = [];
    try {
      const res = await client.getJson<{
        artifacts?: Record<string, unknown>[];
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts?per_page=30`,
      );
      if (Array.isArray(res.data?.artifacts)) {
        rawArtifacts = res.data.artifacts;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("HTTP 404") && !msg.includes("HTTP 403")) {
        onWarning?.(repoKey, `actions artifacts fetch failed: ${msg}`);
      }
      return { records, spanRunIds, laneOutcomeRunIds };
    }

    const eligible: {
      readonly id: number;
      readonly art: Record<string, unknown>;
    }[] = [];
    for (const art of rawArtifacts) {
      if (art?.expired === true) continue;
      if (
        cutoffMs !== null &&
        !isIsoAtOrAfterCutoff(
          art?.updated_at || art?.created_at || "",
          cutoffMs,
        )
      ) {
        continue;
      }
      const id = typeof art?.id === "number" ? art.id : null;
      const name = typeof art?.name === "string" ? art.name : "";
      if (
        id === null ||
        (!name.startsWith("factory-telemetry-") &&
          !name.startsWith("factory-otel-"))
      ) {
        continue;
      }
      eligible.push({ id, art });
      if (eligible.length >= maxColdArtifactsPerRepo) break;
    }

    const resolvedById = new Map<number, CachedArtifact>();
    const unseen: {
      readonly id: number;
      readonly art: Record<string, unknown>;
    }[] = [];
    for (const item of eligible) {
      const cached = getCachedArtifact(item.id);
      if (cached) {
        resolvedById.set(item.id, cached);
      } else if (
        client.hasToken &&
        typeof client.downloadBinary === "function"
      ) {
        unseen.push(item);
      }
    }

    if (unseen.length > 0) {
      const downloaded = await runWithConcurrency(
        unseen,
        artifactConcurrency,
        async (item) => ({
          id: item.id,
          entry: await downloadSingleArtifact(
            owner,
            repo,
            repoKey,
            item.art,
            item.id,
          ),
        }),
      );
      for (const item of downloaded) {
        if (item.entry) resolvedById.set(item.id, item.entry);
      }
    }

    for (const item of eligible) {
      const entry = resolvedById.get(item.id);
      if (!entry) continue;
      const filteredRecords = filterRecordsSince(entry.records, cutoffMs);
      records.push(...filteredRecords);
      if (filteredRecords.length > 0 || cutoffMs === null) {
        for (const rid of entry.spanRunIds) spanRunIds.add(rid);
        for (const rid of entry.laneOutcomeRunIds) laneOutcomeRunIds.add(rid);
      }
    }

    return { records, spanRunIds, laneOutcomeRunIds };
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
          collectRepoArtifacts(target.owner, target.repo, repoKey, cutoffMs),
          collectRepoClosedPrs(target.owner, target.repo, repoKey, cutoffMs),
        ]);

        const runEvents = await collectRepoWorkflowRuns({
          client,
          owner: target.owner,
          repo: target.repo,
          repoKey,
          ...(snapshot ? { snapshot } : {}),
          ...(convention ? { convention } : {}),
          artifactSpanRunIds: artifactData.spanRunIds,
          artifactLaneOutcomeRunIds: artifactData.laneOutcomeRunIds,
          observedAt: input.observedAt,
          ...(cutoff ? { since: cutoff.iso } : {}),
          ...(onWarning ? { onWarning } : {}),
        });

        return [...artifactData.records, ...runEvents, ...prEvents];
      },
    );

    for (const batch of perRepoRecords) {
      combined.push(...batch);
    }

    const coveredCiHoldKeys = new Set<string>();
    for (const ev of combined) {
      if (!ev || typeof ev !== "object" || ev.kind !== "pr-ci-hold") continue;
      const rawPr =
        ev.prNumber ??
        (ev.entityKind === "pr" ? ev.entityId : undefined) ??
        ev.pr;
      const prNum =
        typeof rawPr === "number"
          ? rawPr
          : typeof rawPr === "string" && /^\d+$/u.test(rawPr.trim())
            ? Number(rawPr.trim())
            : null;
      if (prNum === null || !Number.isFinite(prNum)) continue;
      const repoName =
        typeof ev.repository === "string" && ev.repository.trim() !== ""
          ? ev.repository.trim()
          : "*";
      coveredCiHoldKeys.add(`${repoName}#${prNum}`);
    }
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
