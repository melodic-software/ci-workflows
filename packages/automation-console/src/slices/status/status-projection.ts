/**
 * Pure multi-repo fleet status projection and `--json` / `--pretty` renderer.
 * Zero I/O.
 */

import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.ts";
import type {
  FleetStatusReport,
  RepoFleetStatus,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import { reduceWatchPrState } from "../watch-pr/index.mjs";

const DEFAULT_MAX_CONCURRENT = 4;
const PR_STALE_AGE_MS = 86_400_000;

function computePrAgeStats(
  snap: RepoSnapshotInput,
  fallbackObservedAt: string,
): { readonly oldestPrAgeMs: number | null; readonly stalePrCount: number } {
  const timestamps = snap.prTimestamps ?? [];
  if (timestamps.length === 0) {
    return { oldestPrAgeMs: null, stalePrCount: 0 };
  }
  const refMs = Date.parse(snap.observedAt || fallbackObservedAt);
  if (!Number.isFinite(refMs)) {
    return { oldestPrAgeMs: null, stalePrCount: 0 };
  }
  const draftNumbers = new Set(
    snap.prs.filter((pr) => pr.isDraft === true).map((pr) => pr.number),
  );
  let oldestPrAgeMs: number | null = null;
  let stalePrCount = 0;
  for (const item of timestamps) {
    if (draftNumbers.has(item.number)) continue;
    const rawTs = item.createdAt ?? item.updatedAt;
    if (!rawTs) continue;
    const tsMs = Date.parse(rawTs);
    if (!Number.isFinite(tsMs)) continue;
    const ageMs = Math.max(0, refMs - tsMs);
    if (oldestPrAgeMs === null || ageMs > oldestPrAgeMs) {
      oldestPrAgeMs = ageMs;
    }
    if (ageMs >= PR_STALE_AGE_MS) {
      stalePrCount += 1;
    }
  }
  return { oldestPrAgeMs, stalePrCount };
}

export interface ComputeFleetStatusOptions {
  readonly observedAt?: string;
}

export interface RenderStatusOptions {
  readonly pretty?: boolean;
  readonly ndjson?: boolean;
}

/**
 * Project multi-repo snapshots into a deterministic `FleetStatusReport`.
 */
export function computeFleetStatus(
  repoSnapshots: readonly RepoSnapshotInput[],
  options: ComputeFleetStatusOptions = {},
): FleetStatusReport {
  const observedAt =
    options.observedAt ??
    repoSnapshots[0]?.observedAt ??
    new Date().toISOString();

  const repositories: RepoFleetStatus[] = [];
  let totalPrs = 0;
  let readyPrs = 0;
  let waitingPrs = 0;
  let blockedPrs = 0;
  let ciRegressions = 0;
  let ownerGatePendingPrs = 0;

  const sorted = [...repoSnapshots].sort((a, b) =>
    `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`),
  );

  for (const snap of sorted) {
    const state = reduceWatchPrState(null, snap.prs, snap.observedAt);
    const verdicts = state.frontier.verdicts.map((v) => {
      const missing = snap.gaps?.filter((gap) => gap.pr === v.number);
      if (v.status !== "READY" || (!snap.stale && !missing?.length)) return v;
      return Object.freeze({
        number: v.number,
        headSha: v.headSha,
        status: "WAITING" as const,
        exitCode: 6 as const,
        pendingChecks: snap.stale
          ? ["Snapshot out of date"]
          : (missing ?? []).map((g) => g.reason),
        ownerGatePending: false,
      });
    });
    const readyCount = verdicts.filter((v) => v.status === "READY").length;
    const waitingCount = verdicts.filter((v) => v.status === "WAITING").length;
    const blockedCount = verdicts.filter((v) => v.status === "BLOCKED").length;
    totalPrs += verdicts.length;
    readyPrs += readyCount;
    waitingPrs += waitingCount;
    blockedPrs += blockedCount;
    ciRegressions += state.ciRegressions.length;
    ownerGatePendingPrs += state.ownerGatePendingPrs.length;

    const ageStats = computePrAgeStats(snap, observedAt);
    repositories.push(
      Object.freeze({
        repository: `${snap.owner}/${snap.repo}`,
        observedAt: snap.observedAt,
        ...(snap.stale ? { stale: true } : {}),
        ...(snap.lastSuccessAt ? { lastSuccessAt: snap.lastSuccessAt } : {}),
        ...(snap.defaultLimit ? { defaultLimit: true } : {}),
        ...(snap.gaps?.length ? { gaps: snap.gaps } : {}),
        prCount: verdicts.length,
        readyCount,
        waitingCount,
        blockedCount,
        frontierPr:
          snap.stale ||
          snap.gaps?.some(
            (g) => g.source === "Pull requests" || g.pr !== undefined,
          )
            ? null
            : state.frontier.frontierPr,
        ciRegressions: state.ciRegressions,
        ownerGatePendingPrs: state.ownerGatePendingPrs,
        openReadyIssues: snap.openReadyIssues ?? 0,
        activeWipSlots: snap.activeWipSlots ?? 0,
        maxConcurrent: snap.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
        ...(ageStats.oldestPrAgeMs !== null
          ? { oldestPrAgeMs: ageStats.oldestPrAgeMs }
          : {}),
        ...(ageStats.stalePrCount > 0
          ? { stalePrCount: ageStats.stalePrCount }
          : {}),
        ...(snap.unattendedMergeDemotions &&
        snap.unattendedMergeDemotions.length > 0
          ? { unattendedMergeDemotions: snap.unattendedMergeDemotions }
          : {}),
        verdicts,
      }),
    );
  }

  return Object.freeze({
    schemaVersion: 1 as const,
    observedAt,
    summary: Object.freeze({
      repoCount: repositories.length,
      totalPrs,
      readyPrs,
      waitingPrs,
      blockedPrs,
      ciRegressions,
      ownerGatePendingPrs,
    }),
    repositories: Object.freeze(repositories),
  });
}

/**
 * Render `FleetStatusReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 */
export function renderStatusOutput(
  report: FleetStatusReport,
  options: RenderStatusOptions = {},
): string {
  if (!options.pretty) {
    return formatSchemaJson(
      { kind: "status", ...report },
      { ndjson: Boolean(options.ndjson) },
    );
  }
  const lines = [
    "### Repository status",
    "",
    `Observed: \`${report.observedAt}\` | Repos: \`${report.summary.repoCount}\` | PRs: \`${report.summary.totalPrs}\` (\`${report.summary.readyPrs}\` ready, \`${report.summary.waitingPrs}\` waiting, \`${report.summary.blockedPrs}\` blocked)`,
    "",
    "| Repository | PRs | Next PR | Ready / Wait / Blocked | CI Regressions | PRs / limit |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const repo of report.repositories) {
    const frontier =
      repo.frontierPr === null ? "Unknown" : `#${repo.frontierPr}`;
    lines.push(
      `| ${escapeTableCell(repo.repository)} | ${repo.prCount} | ${frontier} | ${repo.readyCount} / ${repo.waitingCount} / ${repo.blockedCount} | ${repo.ciRegressions.length} | ${repo.activeWipSlots}/${repo.maxConcurrent} |`,
    );
  }
  if (report.repositories.length === 0) {
    lines.push("| _none_ | 0 | n/a | 0 / 0 / 0 | 0 | 0/0 |");
  }
  return `${lines.join("\n")}\n`;
}
