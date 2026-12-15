/**
 * Pure KPI scorecard card builder for the automation-console HTML dashboard.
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
  const autoSpark = history
    .filter((h) => h.autonomousMerge.laneEligibleMerges > 0)
    .map((h) => h.autonomousMerge.laneEligibleAutonomousMergeShare);
  const wipSpark = history
    .filter((h) => h.concurrencySaturation.samples > 0)
    .map((h) => h.concurrencySaturation.avgUtilization);
  const churnSpark = history
    .filter(
      (h) => h.prCiHoldChurn.totalPrs > 0 || h.prCiHoldChurn.ciHoldEvents > 0,
    )
    .map((h) => h.prCiHoldChurn.churnRate);
  const mqSpark = history
    .filter((h) => h.mergeQueue.enqueuedCount > 0)
    .map((h) => h.mergeQueue.evictionRate);
  const tokenSpark = history
    .map((h) => h.tokenUsage.totalInputTokens + h.tokenUsage.totalOutputTokens)
    .filter((v) => v > 0);

  const totalTokens =
    kpi.tokenUsage.totalInputTokens + kpi.tokenUsage.totalOutputTokens;
  const cacheCreateTokens = kpi.tokenUsage.totalCacheCreationTokens ?? 0;
  const hasTokenData =
    totalTokens > 0 ||
    kpi.tokenUsage.totalCacheReadTokens > 0 ||
    cacheCreateTokens > 0 ||
    kpi.tokenUsage.totalCostUsd > 0;
  const automationCost = kpi.spendByCategory?.automation.costUsd ?? 0;
  const evalsCost = kpi.spendByCategory?.evals.costUsd ?? 0;
  const maintCost = kpi.spendByCategory?.maintenance.costUsd ?? 0;
  const hasWaste =
    (kpi.wasteSummary?.maxTurnsCount ?? 0) > 0 ||
    (kpi.wasteSummary?.fallbackHandoffCount ?? 0) > 0;

  const hasChurnData =
    kpi.prCiHoldChurn.totalPrs > 0 || kpi.prCiHoldChurn.ciHoldEvents > 0;

  const perfBreachRatio =
    kpi.perfBudget.checksCount > 0
      ? Math.max(
          0,
          Math.min(
            1,
            kpi.perfBudget.budgetBreaches / kpi.perfBudget.checksCount,
          ),
        )
      : null;

  const headroomRatio =
    budget &&
    budget.limit !== null &&
    budget.limit > 0 &&
    budget.remaining !== null
      ? Math.max(0, Math.min(1, budget.remaining / budget.limit))
      : null;

  const oldestPrAgeMs = status.repositories.reduce<number | null>(
    (maxAge, r) => {
      if (
        typeof r.oldestPrAgeMs === "number" &&
        Number.isFinite(r.oldestPrAgeMs)
      ) {
        return maxAge === null
          ? r.oldestPrAgeMs
          : Math.max(maxAge, r.oldestPrAgeMs);
      }
      return maxAge;
    },
    null,
  );

  const leadTone: MetricTone =
    kpi.e2eLeadTime.count === 0 || kpi.e2eLeadTime.p90Ms === null
      ? "neutral"
      : kpi.e2eLeadTime.p90Ms > LEAD_TIME_HIGH_MS
        ? "danger"
        : kpi.e2eLeadTime.p90Ms > LEAD_TIME_WARN_MS
          ? "warn"
          : "ok";

  const autoTone: MetricTone =
    kpi.autonomousMerge.laneEligibleMerges === 0
      ? "neutral"
      : kpi.postMergeRevert.revertRate >= 0.02
        ? "danger"
        : kpi.autonomousMerge.laneEligibleAutonomousMergeShare >= 0.98
          ? kpi.postMergeRevert.revertedMerges > 0
            ? "warn"
            : "ok"
          : kpi.autonomousMerge.laneEligibleAutonomousMergeShare >= 0.8
            ? "warn"
            : "danger";

  const hasWipData = kpi.concurrencySaturation.samples > 0 || totalMaxWip > 0;
  const wipTone: MetricTone = !hasWipData
    ? "neutral"
    : kpi.concurrencySaturation.saturationRate > 0.5 || wipRatio >= 0.9
      ? "danger"
      : wipRatio >= 0.75
        ? "warn"
        : "ok";

  const churnTone: MetricTone = !hasChurnData
    ? "neutral"
    : kpi.prCiHoldChurn.ciHoldEvents === 0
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

  const hasFleetData =
    status.summary.repoCount > 0 ||
    status.summary.totalPrs > 0 ||
    snapshot.bottlenecks.bottlenecks.length > 0;
  const prTone: MetricTone = !hasFleetData
    ? "neutral"
    : status.summary.ciRegressions > 0 || status.summary.blockedPrs > 0
      ? "danger"
      : status.summary.waitingPrs > 0 ||
          snapshot.bottlenecks.bottlenecks.length > 0
        ? "warn"
        : "ok";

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
      label: "End-to-end lead time (p50 / p90)",
      primaryValue:
        kpi.e2eLeadTime.count > 0
          ? `${formatDurationMs(kpi.e2eLeadTime.p50Ms)} / ${formatDurationMs(kpi.e2eLeadTime.p90Ms)}`
          : "No data yet",
      detail:
        kpi.e2eLeadTime.count > 0
          ? `n=${kpi.e2eLeadTime.count}, p50 / p90, min ${formatDurationMs(kpi.e2eLeadTime.minMs)}, max ${formatDurationMs(kpi.e2eLeadTime.maxMs)} (ms/s/m/h)`
          : "0 samples (n=0; p50 / p90; units: ms/s/m/h)",
      tone: leadTone,
      ratio:
        kpi.e2eLeadTime.count > 0 && kpi.e2eLeadTime.p90Ms !== null
          ? Math.min(1, kpi.e2eLeadTime.p90Ms / LEAD_TIME_HIGH_MS)
          : null,
      sparkline: Object.freeze(leadSpark),
    }),
    Object.freeze({
      id: "autonomous-merge",
      label: "Autonomous Merge Share",
      primaryValue:
        kpi.autonomousMerge.laneEligibleMerges > 0
          ? formatPercent(kpi.autonomousMerge.laneEligibleAutonomousMergeShare)
          : kpi.autonomousMerge.totalMerges > 0
            ? "0 lane-eligible"
            : "No data yet",
      detail:
        kpi.autonomousMerge.totalMerges > 0
          ? `${kpi.autonomousMerge.laneEligibleAutonomousMerges}/${kpi.autonomousMerge.laneEligibleMerges} lane-eligible auto; all-PR ${formatPercent(kpi.autonomousMerge.autonomousMergeShare)} (${kpi.autonomousMerge.autonomousMerges}/${kpi.autonomousMerge.totalMerges}, ${kpi.autonomousMerge.humanAuthoredMerges} human-authored), ${kpi.postMergeRevert.revertedMerges} reverts (${formatPercent(kpi.postMergeRevert.revertRate)})`
          : "0 merges recorded (n=0; unit: %; needs pr-merge telemetry)",
      tone: autoTone,
      ratio:
        kpi.autonomousMerge.laneEligibleMerges > 0
          ? kpi.autonomousMerge.laneEligibleAutonomousMergeShare
          : null,
      sparkline: Object.freeze(autoSpark),
    }),
    Object.freeze({
      id: "wip-conwip",
      label: "PRs relative to limits",
      primaryValue: hasWipData ? formatPercent(wipRatio) : "No data yet",
      detail: !hasWipData
        ? "0 samples (n=0; units: %, slots; no repositories tracked)"
        : kpi.concurrencySaturation.samples > 0
          ? `avg ${formatPercent(kpi.concurrencySaturation.avgUtilization)}, ${totalActiveWip}/${totalMaxWip} slots, sat ${formatPercent(kpi.concurrencySaturation.saturationRate)} (n=${kpi.concurrencySaturation.samples})`
          : `${totalActiveWip}/${totalMaxWip} open PRs / limit (includes drafts and default limits)`,
      tone: wipTone,
      ratio: hasWipData ? wipRatio : null,
      sparkline: Object.freeze(wipSpark),
    }),
    Object.freeze({
      id: "ci-hold-churn",
      label: "Repeated CI holds",
      primaryValue: hasChurnData
        ? `${kpi.prCiHoldChurn.ciHoldEvents} holds`
        : "No data yet",
      detail: hasChurnData
        ? `${kpi.prCiHoldChurn.rechecksAfterHold} rechecks, avg ${kpi.prCiHoldChurn.churnRate.toFixed(2)} holds/PR (n=${kpi.prCiHoldChurn.totalPrs} PRs)`
        : "0 CI-hold samples (n=0; unit: holds/PR)",
      tone: churnTone,
      ratio:
        hasChurnData && kpi.prCiHoldChurn.totalPrs > 0
          ? Math.min(1, kpi.prCiHoldChurn.churnRate)
          : null,
      sparkline: Object.freeze(churnSpark),
    }),
    Object.freeze({
      id: "merge-queue",
      label: "Merge-Queue Eviction Rate",
      primaryValue:
        kpi.mergeQueue.enqueuedCount > 0
          ? formatPercent(kpi.mergeQueue.evictionRate)
          : "No data yet",
      detail:
        kpi.mergeQueue.enqueuedCount > 0
          ? `${kpi.mergeQueue.evictedCount}/${kpi.mergeQueue.enqueuedCount} evicted (n=${kpi.mergeQueue.enqueuedCount}, %), residency p50 ${formatDurationMs(kpi.mergeQueue.residencyP50Ms)} / p90 ${formatDurationMs(kpi.mergeQueue.residencyP90Ms)}`
          : "0 merge-queue events (n=0; units: %, ms/s/m/h)",
      tone: mqTone,
      ratio:
        kpi.mergeQueue.enqueuedCount > 0 ? kpi.mergeQueue.evictionRate : null,
      sparkline: Object.freeze(mqSpark),
    }),
    Object.freeze({
      id: "token-usage",
      label: "Token Usage",
      primaryValue: hasTokenData
        ? `${formatCompactCount(totalTokens)} tokens`
        : "No data yet",
      detail: hasTokenData
        ? `In ${formatCompactCount(kpi.tokenUsage.totalInputTokens)} / Out ${formatCompactCount(kpi.tokenUsage.totalOutputTokens)} / CacheRead ${formatCompactCount(kpi.tokenUsage.totalCacheReadTokens)} / CacheCreate ${formatCompactCount(cacheCreateTokens)} ($${kpi.tokenUsage.totalCostUsd.toFixed(4)} USD; Automation $${automationCost.toFixed(2)} / Evals $${evalsCost.toFixed(2)} / Maint $${maintCost.toFixed(2)}; peak ${formatCompactCount(kpi.tokenUsage.peakLegTokens)}/${formatCompactCount(kpi.tokenUsage.peakRunTokens)} tokens)`
        : "0 token events recorded (n=0; units: tokens / USD)",
      tone: !hasTokenData ? "neutral" : hasWaste ? "warn" : "ok",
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
      label: "Check duration budget",
      primaryValue:
        kpi.perfBudget.checksCount > 0
          ? `${kpi.perfBudget.budgetBreaches}/${kpi.perfBudget.checksCount} breaches`
          : "No data yet",
      detail:
        kpi.perfBudget.checksCount > 0
          ? `p95 ${formatDurationMs(kpi.perfBudget.p95DurationMs)} vs budget ${formatDurationMs(kpi.perfBudget.budgetMs)} (n=${kpi.perfBudget.checksCount}; ms/s/m/h)`
          : `0 perf-check samples (n=0; p95; budget ${formatDurationMs(kpi.perfBudget.budgetMs)}; ms/s/m/h)`,
      tone: perfTone,
      ratio: perfBreachRatio,
      sparkline: Object.freeze([]),
    }),
    Object.freeze({
      id: "open-prs-blockers",
      label: "Open PRs & Blockers",
      primaryValue: hasFleetData
        ? `${status.summary.totalPrs} PRs / ${snapshot.bottlenecks.bottlenecks.length} findings`
        : "No data yet",
      detail: hasFleetData
        ? `${status.summary.readyPrs} ready, ${status.summary.waitingPrs} wait, ${status.summary.blockedPrs} blocked, ${status.summary.ciRegressions} CI reg (n=${status.summary.totalPrs} PRs${oldestPrAgeMs !== null ? `, oldest ${formatDurationMs(oldestPrAgeMs)}` : ""})`
        : "0 repositories monitored (n=0; units: PRs / findings)",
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
      label: "Remaining API requests",
      primaryValue:
        headroomRatio !== null && budget
          ? `${formatPercent(headroomRatio)} (${budget.remaining}/${budget.limit})`
          : budget
            ? `${budget.requestsSent} req / ${budget.notModifiedHits} 304s`
            : "offline / n/a",
      detail: budget
        ? `${budget.requestsSent} req, ${budget.notModifiedHits} ETag 304 hits, peak ${formatPercent(budget.peakUtilizationRatio)}, reset ${budget.resetAtIso ?? "n/a"} (units: %, req)`
        : "No live GitHub API budget attached (units: %, req)",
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
          : "No data yet",
      detail:
        kpi.workflowSkipRepeat.totalRuns > 0
          ? `${kpi.workflowSkipRepeat.skippedRuns} skipped, ${kpi.workflowSkipRepeat.repeatRuns} repeated (n=${kpi.workflowSkipRepeat.totalRuns} runs; unit: %)`
          : "0 workflow-run samples (n=0; unit: %)",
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
