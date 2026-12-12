/**
 * Pure spend-breakdown projection and waste/loop bottleneck diagnostics for `slices/bottlenecks`.
 * Zero I/O.
 */

import type { ComputedKpiRollup } from "@melodic-software/factory-core";
import type {
  BottleneckFinding,
  PerfBudgetOffender,
  RepoMainRedBreakdown,
  RepoSnapshotInput,
  SpendBreakdownSummary,
} from "../../shared/types.ts";

const WASTE_HIGH_COUNT_THRESHOLD = 3;
const WASTE_HIGH_COST_USD = 5;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const MAIN_RED_DOD_LIMIT_MS = 15 * MS_PER_MINUTE;

function formatRedDuration(ms: number): string {
  if (ms >= 2 * MS_PER_DAY) return `${(ms / MS_PER_DAY).toFixed(1)}d`;
  if (ms >= 2 * MS_PER_HOUR) return `${(ms / MS_PER_HOUR).toFixed(1)}h`;
  return `${(ms / MS_PER_MINUTE).toFixed(1)}m`;
}

export function buildMainRedAndDemotionFindings(
  mainRedDurationMs: number | null,
  mainRedByRepo: readonly RepoMainRedBreakdown[],
  repoSnapshots: readonly RepoSnapshotInput[],
): readonly BottleneckFinding[] {
  const findings: BottleneckFinding[] = [];
  if (
    mainRedDurationMs !== null &&
    mainRedDurationMs >= MAIN_RED_DOD_LIMIT_MS &&
    mainRedByRepo.length > 0
  ) {
    const repoScope =
      mainRedByRepo.length === 1
        ? (mainRedByRepo[0]?.repository ?? "fleet")
        : "fleet";
    const repoDetail = mainRedByRepo
      .slice(0, 3)
      .map(
        (r) =>
          `${r.repository} ${formatRedDuration(r.durationMs)} (${r.intervals.length}${r.currentlyRed ? ", RED NOW" : ""})`,
      )
      .join(", ");
    const extraRepos =
      mainRedByRepo.length > 3 ? `, +${mainRedByRepo.length - 3} more` : "";
    const activeRedCount = mainRedByRepo.filter(
      (r) => r.currentlyRed === true,
    ).length;
    const hasLiveStatus = mainRedByRepo.some(
      (r) => typeof r.currentlyRed === "boolean",
    );
    const liveNote = hasLiveStatus
      ? activeRedCount > 0
        ? ` [${activeRedCount} currently red]`
        : " [all currently green; rolling off]"
      : "";
    findings.push(
      Object.freeze({
        id: "kpi-main-red",
        category: "merge-queue" as const,
        severity: "medium" as const,
        repository: repoScope,
        metric: "mainRedDurationMs",
        threshold: MAIN_RED_DOD_LIMIT_MS,
        summary: `Main branch red ${formatRedDuration(mainRedDurationMs)}/7d: ${repoDetail}${extraRepos}${liveNote}`,
        metricValue: mainRedDurationMs,
      }),
    );
  }
  for (const snap of repoSnapshots) {
    const demotions = snap.unattendedMergeDemotions ?? [];
    if (demotions.length === 0) continue;
    const repoKey = `${snap.owner}/${snap.repo}`;
    const refs = demotions
      .slice(0, 4)
      .map((d) => `#${d.number} [${d.signal}]`)
      .join(", ");
    const extra = demotions.length > 4 ? `, +${demotions.length - 4} more` : "";
    findings.push(
      Object.freeze({
        id: `unattended-merge-demoted-${repoKey}`,
        category: "merge-queue" as const,
        severity: "medium" as const,
        repository: repoKey,
        metric: "unattendedMergeDemotions.length",
        summary: `Unattended merge demoted (${demotions.length} active record(s): ${refs}${extra})`,
        metricValue: demotions.length,
      }),
    );
  }
  return Object.freeze(findings);
}

/**
 * Project canonical spend breakdown fields from a computed KPI rollup.
 */
export function buildSpendBreakdownSummary(
  kpiRollup: ComputedKpiRollup,
): SpendBreakdownSummary {
  return Object.freeze({
    totalCostUsd: kpiRollup.tokenUsage.totalCostUsd,
    totalInputTokens: kpiRollup.tokenUsage.totalInputTokens,
    totalOutputTokens: kpiRollup.tokenUsage.totalOutputTokens,
    totalCacheReadTokens: kpiRollup.tokenUsage.totalCacheReadTokens,
    totalCacheCreationTokens: kpiRollup.tokenUsage.totalCacheCreationTokens,
    spendByCategory: kpiRollup.spendByCategory,
    spendByLane: kpiRollup.spendByLane,
    spendByCredential: kpiRollup.spendByCredential,
    spendByModel: kpiRollup.spendByModel,
  });
}

const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

function extractMaxTurnsOffenders(
  events: readonly Record<string, unknown>[],
): readonly PerfBudgetOffender[] {
  const offenders: PerfBudgetOffender[] = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const fc =
      typeof ev.failureClass === "string"
        ? ev.failureClass.trim().toLowerCase()
        : typeof ev.class === "string"
          ? ev.class.trim().toLowerCase()
          : "";
    const sr =
      typeof ev.stopReason === "string"
        ? ev.stopReason.trim().toLowerCase()
        : typeof ev.stop_reason === "string"
          ? ev.stop_reason.trim().toLowerCase()
          : "";
    if (fc !== "max-turns" && sr !== "error_max_turns" && sr !== "max_turns") {
      continue;
    }
    const repository =
      typeof ev.repository === "string" && ev.repository.trim() !== ""
        ? ev.repository.trim()
        : "unknown";
    const job =
      typeof ev.lane === "string" && ev.lane.trim() !== ""
        ? ev.lane.trim()
        : "unknown";
    const durationMs =
      typeof ev.durationMs === "number" &&
      Number.isFinite(ev.durationMs) &&
      ev.durationMs >= 0
        ? ev.durationMs
        : 0;
    const rawUrl =
      typeof ev.url === "string" && ev.url.trim() !== ""
        ? ev.url.trim()
        : undefined;
    const runId =
      typeof ev.runId === "number" && Number.isFinite(ev.runId) && ev.runId > 0
        ? String(Math.trunc(ev.runId))
        : typeof ev.runId === "string" && /^\d+$/u.test(ev.runId.trim())
          ? ev.runId.trim()
          : null;
    const url =
      rawUrl ??
      (runId !== null && REPO_SLUG_PATTERN.test(repository)
        ? `https://github.com/${repository}/actions/runs/${runId}`
        : undefined);
    offenders.push(
      Object.freeze({
        job,
        repository,
        durationMs,
        ...(url ? { url } : {}),
      }),
    );
  }
  offenders.sort(
    (a, b) =>
      b.durationMs - a.durationMs ||
      a.repository.localeCompare(b.repository) ||
      a.job.localeCompare(b.job),
  );
  return Object.freeze(offenders.slice(0, 10));
}

/**
 * Emit bottleneck diagnostics when non-zero `max-turns` loops or fallback handoff
 * leaks are detected in the KPI rollup waste summary.
 */
export function buildWasteBottlenecks(
  kpiRollup: ComputedKpiRollup,
  events: readonly Record<string, unknown>[] = [],
): readonly BottleneckFinding[] {
  const findings: BottleneckFinding[] = [];
  const waste = kpiRollup.wasteSummary;

  if (waste.maxTurnsCount > 0) {
    const repoEntries = Object.entries(waste.maxTurnsByRepo ?? {}).sort(
      (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]),
    );
    const repoScope =
      repoEntries.length === 1 ? (repoEntries[0]?.[0] ?? "fleet") : "fleet";
    const topRepos = repoEntries
      .slice(0, 3)
      .map(([repo, stats]) => `${repo} (${stats.count})`)
      .join(", ");
    const repoSuffix = topRepos ? `; repos: ${topRepos}` : "";
    const topLanes = kpiRollup.spendByLane
      .filter((lane) => lane.maxTurnsCount > 0)
      .slice(0, 3)
      .map((lane) => `${lane.lane} (${lane.maxTurnsCount})`)
      .join(", ");
    const laneSuffix = topLanes ? `; lanes: ${topLanes}` : "";
    const topOffenders = extractMaxTurnsOffenders(events);
    const severity: BottleneckFinding["severity"] =
      waste.maxTurnsCount >= WASTE_HIGH_COUNT_THRESHOLD ||
      waste.maxTurnsCostUsd >= WASTE_HIGH_COST_USD
        ? "high"
        : "medium";
    findings.push(
      Object.freeze({
        id: "kpi-max-turns",
        category: "tokens" as const,
        severity,
        ...(repoEntries.length > 0 ? { repository: repoScope } : {}),
        metric: "wasteSummary.maxTurnsCount",
        ...(topOffenders.length > 0 ? { topOffenders } : {}),
        summary: `${waste.maxTurnsCount} run(s) hit max-turns ($${waste.maxTurnsCostUsd.toFixed(2)} wasted${repoSuffix}${laneSuffix})`,
        metricValue: waste.maxTurnsCount,
      }),
    );
  }

  if (waste.fallbackHandoffCount > 0) {
    const topReasons = Object.entries(waste.handoffReasons)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([reason, count]) => `${reason} (${count})`)
      .join(", ");
    const reasonSuffix = topReasons ? `; reasons: ${topReasons}` : "";
    const severity: BottleneckFinding["severity"] =
      waste.fallbackHandoffCount >= WASTE_HIGH_COUNT_THRESHOLD ||
      waste.fallbackCostUsd >= WASTE_HIGH_COST_USD
        ? "high"
        : "medium";
    findings.push(
      Object.freeze({
        id: "kpi-fallback-handoffs",
        category: "tokens" as const,
        severity,
        metric: "wasteSummary.fallbackHandoffCount",
        summary: `${waste.fallbackHandoffCount} fallback handoff(s) ($${waste.fallbackCostUsd.toFixed(2)} fallback spend${reasonSuffix})`,
        metricValue: waste.fallbackHandoffCount,
      }),
    );
  }

  return Object.freeze(findings);
}
