/**
 * Live GitHub Actions workflow runs, OTel artifact ZIPs, merged PR lead times,
 * open PR CI-hold churn, and WIP concurrency collector for `slices/daemon`.
 */

import type {
  MonitoredRepoConfig,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import {
  asRecord,
  buildSnapshotPrCiHoldEvents,
  mapClosedPrsToEvents,
  mapWorkflowRunsToEvents,
} from "./telemetry-mappers.ts";
import {
  collectRunIdsFromRecords,
  extractZipEntries,
  normalizeArtifactRecord,
  parseJsonlText,
} from "./zip-extractor.ts";

const MAX_ARTIFACT_CACHE_SIZE = 200;
const MAX_CONCURRENCY_HISTORY = 24;

interface CachedArtifact {
  readonly records: readonly Record<string, unknown>[];
  readonly spanRunIds: readonly string[];
  readonly laneOutcomeRunIds: readonly string[];
}

export interface TelemetryCollectorOptions {
  readonly client: GitHubEtagClient;
  readonly maxArtifactCacheSize?: number;
  readonly onWarning?: (repository: string, message: string) => void;
}

export interface CollectCycleInput {
  readonly targets: readonly MonitoredRepoConfig[];
  readonly snapshots: readonly RepoSnapshotInput[];
  readonly fileEvents?: readonly Record<string, unknown>[];
  readonly observedAt: string;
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
 * Create a live GitHub telemetry collector with ETag caching and bounded artifact LRU cache.
 */
export function createTelemetryCollector(
  options: TelemetryCollectorOptions,
): TelemetryCollector {
  const { client, onWarning } = options;
  const maxCacheSize = Math.max(
    1,
    options.maxArtifactCacheSize ?? MAX_ARTIFACT_CACHE_SIZE,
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

  async function collectRepoArtifacts(
    owner: string,
    repo: string,
    repoKey: string,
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

    const decoder = new TextDecoder("utf-8", { fatal: false });
    for (const art of rawArtifacts) {
      if (art?.expired === true) continue;
      const id = typeof art?.id === "number" ? art.id : null;
      const name = typeof art?.name === "string" ? art.name : "";
      if (
        id === null ||
        (!name.startsWith("factory-telemetry-") &&
          !name.startsWith("factory-otel-"))
      ) {
        continue;
      }

      let cached = getCachedArtifact(id);
      if (!cached) {
        if (!client.hasToken || typeof client.downloadBinary !== "function") {
          continue;
        }
        try {
          const zipBytes = await client.downloadBinary(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${id}/zip`,
          );
          const parsedRecords: Record<string, unknown>[] = [];
          for (const entry of extractZipEntries(zipBytes)) {
            if (!entry.name.toLowerCase().endsWith(".jsonl")) continue;
            for (const rec of parseJsonlText(decoder.decode(entry.data))) {
              if (rec.kind === "kpi-rollup") continue;
              const normalized = normalizeArtifactRecord(rec);
              if (
                normalized.kind === "pr-ci-hold" &&
                typeof normalized.repository !== "string"
              ) {
                parsedRecords.push(
                  Object.freeze({ ...normalized, repository: repoKey }),
                );
              } else {
                parsedRecords.push(normalized);
              }
            }
          }
          const wfRun = asRecord(art.workflow_run);
          const fallbackRunId =
            typeof wfRun?.id === "number" ? String(wfRun.id) : null;
          const runIds = collectRunIdsFromRecords(parsedRecords, fallbackRunId);
          cached = Object.freeze({
            records: Object.freeze(parsedRecords),
            spanRunIds: Object.freeze(runIds.spanRunIds),
            laneOutcomeRunIds: Object.freeze(runIds.laneOutcomeRunIds),
          });
          setCachedArtifact(id, cached);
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
          continue;
        }
      }

      records.push(...cached.records);
      for (const rid of cached.spanRunIds) spanRunIds.add(rid);
      for (const rid of cached.laneOutcomeRunIds) laneOutcomeRunIds.add(rid);
    }

    return { records, spanRunIds, laneOutcomeRunIds };
  }

  async function collectRepoWorkflowRuns(params: {
    readonly owner: string;
    readonly repo: string;
    readonly repoKey: string;
    readonly artifactSpanRunIds: ReadonlySet<string>;
    readonly artifactLaneOutcomeRunIds: ReadonlySet<string>;
    readonly observedAt: string;
  }): Promise<Record<string, unknown>[]> {
    const {
      owner,
      repo,
      repoKey,
      artifactSpanRunIds,
      artifactLaneOutcomeRunIds,
      observedAt,
    } = params;
    try {
      const res = await client.getJson<{
        workflow_runs?: Record<string, unknown>[];
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?per_page=50`,
      );
      const runs = Array.isArray(res.data?.workflow_runs)
        ? res.data.workflow_runs
        : [];
      return mapWorkflowRunsToEvents(
        runs,
        repoKey,
        artifactSpanRunIds,
        artifactLaneOutcomeRunIds,
        observedAt,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.includes("HTTP 404")) {
        onWarning?.(repoKey, `workflow runs fetch failed: ${msg}`);
      }
      return [];
    }
  }

  async function collectRepoClosedPrs(
    owner: string,
    repo: string,
    repoKey: string,
  ): Promise<Record<string, unknown>[]> {
    try {
      const res = await client.getJson<Record<string, unknown>[]>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
      );
      const pulls = Array.isArray(res.data) ? res.data : [];
      return mapClosedPrsToEvents(pulls, repoKey);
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
    const combined: Record<string, unknown>[] = [...(input.fileEvents ?? [])];

    for (const target of input.targets) {
      const repoKey = `${target.owner}/${target.repo}`;
      const artifactData = await collectRepoArtifacts(
        target.owner,
        target.repo,
        repoKey,
      );
      combined.push(...artifactData.records);

      const runEvents = await collectRepoWorkflowRuns({
        owner: target.owner,
        repo: target.repo,
        repoKey,
        artifactSpanRunIds: artifactData.spanRunIds,
        artifactLaneOutcomeRunIds: artifactData.laneOutcomeRunIds,
        observedAt: input.observedAt,
      });
      combined.push(...runEvents);

      const prEvents = await collectRepoClosedPrs(
        target.owner,
        target.repo,
        repoKey,
      );
      combined.push(...prEvents);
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
    }

    if (input.snapshots.length > 0) {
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
