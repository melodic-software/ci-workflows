/**
 * Pure KPI scorecard card builder for the factory-monitor HTML dashboard.
 * Zero I/O. Derives all 10 scorecard metrics from canonical `KpiRollup`, `FleetStatusReport`, and `RateLimitBudgetState`.
 */

import {
  formatCompactCount,
  formatDurationMs,
  formatPercent,
  type KpiCardViewModel,
  type MetricTone,
  type NormalizedDashboardSnapshot,
} from "./formatters.ts";

const LEAD_TIME_WARN_MS = 14_400_000;
const LEAD_TIME_HIGH_MS = 86_400_000;

/**
 * Build ordered KPI cards covering E2E lead time, autonomous merge share, WIP/CONWIP,
 * CI hold churn, merge-queue evictions, token usage, perf budget, open PRs/blockers,
 * rate-limit headroom, and workflow skip/repeat rate.
 */
export function buildKpiCards(
  snapshot: NormalizedDashboardSnapshot,
): readonly KpiCardViewModel[] {
  const kpi = snapshot.bottlenecks.kpiRollup;
  const status = snapshot.status;
  const budget = snapshot.budget;
  const history = snapshot.history;

  const totalActiveWip = status.repositories.reduce(
    (sum, r) => sum + r.activeWipSlots,
    0,
  );
  const totalMaxWip = status.repositories.reduce(
    (sum, r) => sum + r.maxConcurrent,
    0,
  );
  const wipRatio =
    kpi.concurrencySaturation.samples > 0
      ? kpi.concurrencySaturation.avgUtilization
      : totalMaxWip > 0
        ? Math.min(1, totalActiveWip / totalMaxWip)
        : 0;

  const leadSpark = history
    .map((h) => h.e2eLeadTime.p90Ms ?? h.e2eLeadTime.p50Ms)
    .filter((v): v is number => typeof v === "number");
  const autoSpark = history.map((h) => h.autonomousMerge.autonomousMergeShare);
  const wipSpark = history.map((h) => h.concurrencySaturation.avgUtilization);
  const churnSpark = history.map((h) => h.prCiHoldChurn.churnRate);
  const mqSpark = history.map((h) => h.mergeQueue.evictionRate);
  const tokenSpark = history.map(
    (h) => h.tokenUsage.totalInputTokens + h.tokenUsage.totalOutputTokens,
  );

  const totalTokens =
    kpi.tokenUsage.totalInputTokens + kpi.tokenUsage.totalOutputTokens;

  const perfPassRatio =
    kpi.perfBudget.checksCount > 0
      ? Math.max(
          0,
          1 - kpi.perfBudget.budgetBreaches / kpi.perfBudget.checksCount,
        )
      : null;

  const headroomRatio =
    budget &&
    budget.limit !== null &&
    budget.limit > 0 &&
    budget.remaining !== null
      ? Math.max(0, Math.min(1, budget.remaining / budget.limit))
      : null;

  const leadTone: MetricTone =
    kpi.e2eLeadTime.p90Ms === null
      ? "neutral"
      : kpi.e2eLeadTime.p90Ms > LEAD_TIME_HIGH_MS
        ? "danger"
        : kpi.e2eLeadTime.p90Ms > LEAD_TIME_WARN_MS
          ? "warn"
          : "ok";

  const autoTone: MetricTone =
    kpi.autonomousMerge.totalMerges === 0
      ? "neutral"
      : kpi.postMergeRevert.revertedMerges > 0
        ? "danger"
        : kpi.autonomousMerge.autonomousMergeShare >= 0.8
          ? "ok"
          : "warn";

  const wipTone: MetricTone =
    kpi.concurrencySaturation.samples === 0 && totalMaxWip === 0
      ? "neutral"
      : kpi.concurrencySaturation.saturationRate > 0.5 || wipRatio >= 0.9
        ? "danger"
        : wipRatio >= 0.75
          ? "warn"
          : "ok";

  const churnTone: MetricTone =
    kpi.prCiHoldChurn.ciHoldEvents === 0
      ? "ok"
      : kpi.prCiHoldChurn.churnRate >= 1
        ? "danger"
        : "warn";

  const mqTone: MetricTone =
    kpi.mergeQueue.enqueuedCount === 0
      ? "neutral"
      : kpi.mergeQueue.evictionRate > 0.25
        ? "danger"
        : kpi.mergeQueue.evictedCount > 0
          ? "warn"
          : "ok";

  const perfTone: MetricTone =
    kpi.perfBudget.checksCount === 0
      ? "neutral"
      : kpi.perfBudget.budgetBreaches > 0
        ? "warn"
        : "ok";

  const prTone: MetricTone =
    status.summary.ciRegressions > 0 || status.summary.blockedPrs > 0
      ? "danger"
      : status.summary.waitingPrs > 0
        ? "warn"
        : status.summary.totalPrs > 0
          ? "ok"
          : "neutral";

  const budgetTone: MetricTone =
    headroomRatio === null
      ? "neutral"
      : headroomRatio < 0.15
        ? "danger"
        : headroomRatio < 0.35
          ? "warn"
          : "ok";

  const skipTone: MetricTone =
    kpi.workflowSkipRepeat.totalRuns === 0
      ? "neutral"
      : kpi.workflowSkipRepeat.skipRate > 0.2 ||
          kpi.workflowSkipRepeat.repeatRate > 0.2
        ? "warn"
        : "ok";

  return Object.freeze([
    Object.freeze({
      id: "e2e-lead-time",
      label: "E2E Lead Time (p50 / p90)",
      primaryValue: `${formatDurationMs(kpi.e2eLeadTime.p50Ms)} / ${formatDurationMs(kpi.e2eLeadTime.p90Ms)}`,
      detail: `n=${kpi.e2eLeadTime.count}, min ${formatDurationMs(kpi.e2eLeadTime.minMs)}, max ${formatDurationMs(kpi.e2eLeadTime.maxMs)}`,
      tone: leadTone,
      ratio:
        kpi.e2eLeadTime.p90Ms !== null
          ? Math.min(1, kpi.e2eLeadTime.p90Ms / LEAD_TIME_HIGH_MS)
          : null,
      sparkline: Object.freeze(leadSpark),
    }),
    Object.freeze({
      id: "autonomous-merge",
      label: "Autonomous Merge Share",
      primaryValue:
        kpi.autonomousMerge.totalMerges > 0
          ? formatPercent(kpi.autonomousMerge.autonomousMergeShare)
          : "n/a",
      detail: `${kpi.autonomousMerge.autonomousMerges}/${kpi.autonomousMerge.totalMerges} auto, ${kpi.postMergeRevert.revertedMerges} reverts (${formatPercent(kpi.postMergeRevert.revertRate)})`,
      tone: autoTone,
      ratio:
        kpi.autonomousMerge.totalMerges > 0
          ? kpi.autonomousMerge.autonomousMergeShare
          : null,
      sparkline: Object.freeze(autoSpark),
    }),
    Object.freeze({
      id: "wip-conwip",
      label: "WIP / CONWIP Utilization",
      primaryValue:
        kpi.concurrencySaturation.samples > 0 || totalMaxWip > 0
          ? formatPercent(wipRatio)
          : "n/a",
      detail: `Slots ${totalActiveWip}/${totalMaxWip}, sat ${formatPercent(kpi.concurrencySaturation.saturationRate)} (${kpi.concurrencySaturation.samples} samples)`,
      tone: wipTone,
      ratio:
        kpi.concurrencySaturation.samples > 0 || totalMaxWip > 0
          ? wipRatio
          : null,
      sparkline: Object.freeze(wipSpark),
    }),
    Object.freeze({
      id: "ci-hold-churn",
      label: "CI Hold Churn",
      primaryValue: `${kpi.prCiHoldChurn.ciHoldEvents} holds`,
      detail: `${kpi.prCiHoldChurn.rechecksAfterHold} rechecks, rate ${kpi.prCiHoldChurn.churnRate.toFixed(2)} across ${kpi.prCiHoldChurn.totalPrs} PRs`,
      tone: churnTone,
      ratio:
        kpi.prCiHoldChurn.totalPrs > 0
          ? Math.min(1, kpi.prCiHoldChurn.churnRate)
          : 0,
      sparkline: Object.freeze(churnSpark),
    }),
    Object.freeze({
      id: "merge-queue",
      label: "Merge-Queue Eviction Rate",
      primaryValue:
        kpi.mergeQueue.enqueuedCount > 0
          ? formatPercent(kpi.mergeQueue.evictionRate)
          : "n/a",
      detail: `${kpi.mergeQueue.evictedCount}/${kpi.mergeQueue.enqueuedCount} evicted, residency p90 ${formatDurationMs(kpi.mergeQueue.residencyP90Ms)}`,
      tone: mqTone,
      ratio:
        kpi.mergeQueue.enqueuedCount > 0 ? kpi.mergeQueue.evictionRate : null,
      sparkline: Object.freeze(mqSpark),
    }),
    Object.freeze({
      id: "token-usage",
      label: "Token Usage",
      primaryValue: formatCompactCount(totalTokens),
      detail: `In ${formatCompactCount(kpi.tokenUsage.totalInputTokens)} / Out ${formatCompactCount(kpi.tokenUsage.totalOutputTokens)} / Cache ${formatCompactCount(kpi.tokenUsage.totalCacheReadTokens)} ($${kpi.tokenUsage.totalCostUsd.toFixed(4)})`,
      tone: totalTokens > 0 ? "ok" : "neutral",
      ratio:
        kpi.tokenUsage.peakRunTokens > 0
          ? Math.min(
              1,
              kpi.tokenUsage.peakLegTokens / kpi.tokenUsage.peakRunTokens,
            )
          : null,
      sparkline: Object.freeze(tokenSpark),
    }),
    Object.freeze({
      id: "perf-budget",
      label: "Perf Budget",
      primaryValue:
        kpi.perfBudget.checksCount > 0
          ? `${kpi.perfBudget.budgetBreaches}/${kpi.perfBudget.checksCount} breaches`
          : "n/a",
      detail: `p95 ${formatDurationMs(kpi.perfBudget.p95DurationMs)} vs budget ${formatDurationMs(kpi.perfBudget.budgetMs)}`,
      tone: perfTone,
      ratio: perfPassRatio,
      sparkline: Object.freeze([]),
    }),
    Object.freeze({
      id: "open-prs-blockers",
      label: "Open PRs & Blockers",
      primaryValue: `${status.summary.totalPrs} PRs / ${snapshot.bottlenecks.bottlenecks.length} findings`,
      detail: `${status.summary.readyPrs} ready, ${status.summary.waitingPrs} wait, ${status.summary.blockedPrs} blocked, ${status.summary.ciRegressions} CI reg`,
      tone: prTone,
      ratio: null,
      sparkline: Object.freeze([]),
      stackedSegments: Object.freeze([
        Object.freeze({
          label: "Ready",
          value: status.summary.readyPrs,
          tone: "ok" as const,
        }),
        Object.freeze({
          label: "Waiting",
          value: status.summary.waitingPrs,
          tone: "warn" as const,
        }),
        Object.freeze({
          label: "Blocked",
          value: status.summary.blockedPrs,
          tone: "danger" as const,
        }),
      ]),
    }),
    Object.freeze({
      id: "rate-limit-headroom",
      label: "Rate-Limit Headroom",
      primaryValue:
        headroomRatio !== null && budget
          ? `${formatPercent(headroomRatio)} (${budget.remaining}/${budget.limit})`
          : "offline / n/a",
      detail: budget
        ? `${budget.requestsSent} reqs, ${budget.notModifiedHits} ETag 304 hits, reset ${budget.resetAtIso ?? "n/a"}`
        : "No live GitHub API budget telemetry attached",
      tone: budgetTone,
      ratio: headroomRatio,
      sparkline: Object.freeze([]),
    }),
    Object.freeze({
      id: "skip-repeat",
      label: "Workflow Skip / Repeat",
      primaryValue:
        kpi.workflowSkipRepeat.totalRuns > 0
          ? `${formatPercent(kpi.workflowSkipRepeat.skipRate)} / ${formatPercent(kpi.workflowSkipRepeat.repeatRate)}`
          : "n/a",
      detail: `${kpi.workflowSkipRepeat.skippedRuns} skipped, ${kpi.workflowSkipRepeat.repeatRuns} repeated of ${kpi.workflowSkipRepeat.totalRuns} runs`,
      tone: skipTone,
      ratio:
        kpi.workflowSkipRepeat.totalRuns > 0
          ? Math.min(
              1,
              kpi.workflowSkipRepeat.skipRate +
                kpi.workflowSkipRepeat.repeatRate,
            )
          : null,
      sparkline: Object.freeze([]),
    }),
  ]);
}
