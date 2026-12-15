/**
 * Pure Program DoD Scorecard builder (control-hub#39 6 exit KPIs).
 * Zero I/O. Derives pass / fail / pending status from normalized dashboard telemetry.
 */

import type {
  DodKpiItem,
  DodScorecard,
  DodStatus,
} from "../../shared/types.ts";
import {
  formatDurationMs,
  formatPercent,
  type MetricTone,
  type NormalizedDashboardSnapshot,
} from "./formatters.ts";
import type { StageMetricsSummary } from "./stage-taxonomy.ts";

const DOD_E2E_P50_TARGET_MS = 45 * 60_000;
const DOD_E2E_P90_TARGET_MS = 3 * 3_600_000;
const DOD_PR_CI_FAIL_MAX = 0.15;
const DOD_MQ_EVICTION_MAX = 0.05;
const DOD_MAIN_RED_MAX_MS = 15 * 60_000;
const DOD_TOKEN_PEAK_MAX = 0.5;
const DOD_AUTONOMOUS_MERGE_MIN = 0.98;

interface MakeDodItemInput {
  readonly id: string;
  readonly label: string;
  readonly target: string;
  readonly currentValue: string;
  readonly status: DodStatus;
  readonly detail: string;
}

function statusTone(status: DodStatus): MetricTone {
  if (status === "pass") return "ok";
  if (status === "fail") return "danger";
  return "neutral";
}

function makeItem(input: MakeDodItemInput): DodKpiItem {
  return Object.freeze({
    ...input,
    tone: statusTone(input.status),
  });
}

function evaluateE2eLeadTime(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const lead = snapshot.bottlenecks.kpiRollup.e2eLeadTime;
  const target = "p50 < 45m / p90 < 3h";
  if (lead.count === 0 || lead.p50Ms === null || lead.p90Ms === null) {
    return makeItem({
      id: "e2e-lead-time",
      label: "End-to-end lead time",
      target,
      currentValue: "Pending (n=0)",
      status: "pending",
      detail: "Awaiting merged PR lead-time telemetry",
    });
  }
  const pass =
    lead.p50Ms < DOD_E2E_P50_TARGET_MS && lead.p90Ms < DOD_E2E_P90_TARGET_MS;
  return makeItem({
    id: "e2e-lead-time",
    label: "End-to-end lead time",
    target,
    currentValue: `${formatDurationMs(lead.p50Ms)} / ${formatDurationMs(lead.p90Ms)}`,
    status: pass ? "pass" : "fail",
    detail: `n=${lead.count} merged PRs (target ${target})`,
  });
}

function evaluatePrCiReliability(
  snapshot: NormalizedDashboardSnapshot,
  stages: readonly StageMetricsSummary[],
): DodKpiItem {
  const churn = snapshot.bottlenecks.kpiRollup.prCiHoldChurn;
  const prStage = stages.find((s) => s.id === "pr-pipeline");
  const target = "raw fail < 15% & circular holds 0";

  const hasRunTelemetry = prStage !== undefined && prStage.spanCount > 0;
  const rawFailRate = hasRunTelemetry
    ? prStage.failureCount / prStage.spanCount
    : null;
  const hasHoldTelemetry =
    churn.totalPrs > 0 || churn.ciHoldEvents > 0 || churn.rechecksAfterHold > 0;
  const circularHolds = churn.rechecksAfterHold;

  if (!hasRunTelemetry && !hasHoldTelemetry) {
    return makeItem({
      id: "pr-ci-reliability",
      label: "Failed and repeated PR checks",
      target,
      currentValue: "Pending (n=0)",
      status: "pending",
      detail: "Awaiting PR pipeline runs and CI-hold telemetry",
    });
  }

  const rawFailViolated =
    rawFailRate !== null && rawFailRate >= DOD_PR_CI_FAIL_MAX;
  const circularViolated = circularHolds > 0;
  const status: DodStatus =
    rawFailViolated || circularViolated
      ? "fail"
      : !hasRunTelemetry || !hasHoldTelemetry
        ? "pending"
        : "pass";

  const failLabel =
    rawFailRate !== null
      ? `${formatPercent(rawFailRate)} fail`
      : "runs pending";
  const holdLabel = hasHoldTelemetry
    ? `${circularHolds} circular holds`
    : "holds pending";
  const runDetail = hasRunTelemetry
    ? `${prStage.failureCount}/${prStage.spanCount} pipeline runs failed`
    : "PR-pipeline run telemetry unavailable";
  const holdDetail = hasHoldTelemetry
    ? `${circularHolds} circular recheck(s) across ${churn.totalPrs} PR(s)`
    : "CI-hold telemetry unavailable";

  return makeItem({
    id: "pr-ci-reliability",
    label: "Failed and repeated PR checks",
    target,
    currentValue: `${failLabel} / ${holdLabel}`,
    status,
    detail: `${runDetail}; ${holdDetail}`,
  });
}

function evaluateMergeQueueHealth(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const mq = snapshot.bottlenecks.kpiRollup.mergeQueue;
  const mainRedMs = snapshot.mainRedDurationMs;
  const target = "MQ eviction < 5% & main red < 15m/7d";

  const hasMqTelemetry = mq.enqueuedCount > 0;
  const hasMainRedTelemetry = mainRedMs !== null;

  if (!hasMqTelemetry && !hasMainRedTelemetry) {
    return makeItem({
      id: "merge-queue-health",
      label: "Queue removals and main branch failures",
      target,
      currentValue: "Pending (n=0)",
      status: "pending",
      detail: "Awaiting merge-queue and main-branch 7d red duration telemetry",
    });
  }

  const mqViolated = hasMqTelemetry && mq.evictionRate >= DOD_MQ_EVICTION_MAX;
  const mainRedViolated =
    hasMainRedTelemetry && mainRedMs >= DOD_MAIN_RED_MAX_MS;
  const status: DodStatus =
    mqViolated || mainRedViolated
      ? "fail"
      : !hasMqTelemetry || !hasMainRedTelemetry
        ? "pending"
        : "pass";

  const mqLabel = hasMqTelemetry
    ? `${formatPercent(mq.evictionRate)} evict`
    : "MQ pending";
  const redLabel = hasMainRedTelemetry
    ? `${formatDurationMs(mainRedMs)} red`
    : "main red pending";
  const mqDetail = hasMqTelemetry
    ? `${mq.evictedCount}/${mq.enqueuedCount} MQ evicted (target < 5%)`
    : "merge-queue telemetry unavailable";
  const formatRedAttribution = (): string => {
    if (snapshot.mainRedByRepo.length === 0) return "";
    const top = snapshot.mainRedByRepo
      .slice(0, 3)
      .map(
        (item) =>
          `${item.repository} ${formatDurationMs(item.durationMs)} (${item.intervals.length}${item.currentlyRed ? ", RED NOW" : ""})`,
      );
    const extra =
      snapshot.mainRedByRepo.length > 3
        ? `, +${snapshot.mainRedByRepo.length - 3} more`
        : "";
    return ` [${top.join(", ")}${extra}]`;
  };
  const hasLiveMainState = snapshot.mainRedByRepo.some(
    (item) => typeof item.currentlyRed === "boolean",
  );
  const activeRedRepos = snapshot.mainRedByRepo.filter(
    (item) => item.currentlyRed === true,
  ).length;
  const mainStateNote = hasLiveMainState
    ? activeRedRepos > 0
      ? ` (${activeRedRepos} currently red)`
      : " (all currently green; rolling off)"
    : "";
  const redDetail = hasMainRedTelemetry
    ? `main red ${formatDurationMs(mainRedMs)}/7d${mainStateNote}${formatRedAttribution()} (target < 15m/7d)`
    : "main-branch 7d red duration telemetry unavailable";

  return makeItem({
    id: "merge-queue-health",
    label: "Queue removals and main branch failures",
    target,
    currentValue: `${mqLabel} / ${redLabel}`,
    status,
    detail: `${mqDetail}; ${redDetail}`,
  });
}

function evaluateGithubTokenPeak(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const budget = snapshot.budget;
  const target = "peak < 50%";
  const hasBudgetData =
    budget !== null &&
    (budget.requestsSent > 0 ||
      budget.limit !== null ||
      budget.peakUtilizationRatio > 0);
  if (!hasBudgetData) {
    return makeItem({
      id: "github-token-peak",
      label: "Peak GitHub API use",
      target,
      currentValue: "Pending (offline)",
      status: "pending",
      detail: "No live GitHub API rate-limit budget attached",
    });
  }
  const pass = budget.peakUtilizationRatio < DOD_TOKEN_PEAK_MAX;
  return makeItem({
    id: "github-token-peak",
    label: "Peak GitHub API use",
    target,
    currentValue: formatPercent(budget.peakUtilizationRatio),
    status: pass ? "pass" : "fail",
    detail: `${budget.remaining ?? "n/a"}/${budget.limit ?? "n/a"} remaining, ${budget.notModifiedHits} ETag 304 hits`,
  });
}

function evaluateAutonomousMerge(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const auto = snapshot.bottlenecks.kpiRollup.autonomousMerge;
  const target = ">= 98% (lane-eligible)";
  if (auto.totalMerges === 0) {
    return makeItem({
      id: "autonomous-merge-share",
      label: "Autonomous Merge Share",
      target,
      currentValue: "Pending (n=0)",
      status: "pending",
      detail: "Awaiting merged PR autonomy telemetry",
    });
  }
  if (auto.laneEligibleMerges === 0) {
    return makeItem({
      id: "autonomous-merge-share",
      label: "Autonomous Merge Share",
      target,
      currentValue: "Pending (0 lane-eligible)",
      status: "pending",
      detail: `0 lane-eligible merges; all-PR ${formatPercent(auto.autonomousMergeShare)} (${auto.autonomousMerges}/${auto.totalMerges}, ${auto.humanAuthoredMerges} human-authored excluded)`,
    });
  }
  const pass =
    auto.laneEligibleAutonomousMergeShare >= DOD_AUTONOMOUS_MERGE_MIN;
  return makeItem({
    id: "autonomous-merge-share",
    label: "Autonomous Merge Share",
    target,
    currentValue: formatPercent(auto.laneEligibleAutonomousMergeShare),
    status: pass ? "pass" : "fail",
    detail: `${auto.laneEligibleAutonomousMerges}/${auto.laneEligibleMerges} lane-eligible auto (${auto.laneEligibleManualMerges} manual); all-PR ${formatPercent(auto.autonomousMergeShare)} (${auto.autonomousMerges}/${auto.totalMerges}, ${auto.humanAuthoredMerges} human-authored excluded)`,
  });
}

function evaluateIssueBurndown(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const { status, bottlenecks } = snapshot;
  const measure = {
    id: "issue-burndown",
    label: "Ready issues and high alerts",
    target: "0 open ready issues / 0 high alerts",
  } as const;
  if (status.summary.repoCount === 0) {
    return makeItem({
      ...measure,
      currentValue: "Pending (0 repos)",
      status: "pending",
      detail: "No monitored repositories attached yet",
    });
  }

  const totalReadyIssues = status.repositories.reduce(
    (sum, r) => sum + r.openReadyIssues,
    0,
  );
  const totalActiveWip = status.repositories.reduce(
    (sum, r) => sum + r.activeWipSlots,
    0,
  );
  const highAlerts = bottlenecks.bottlenecks.filter(
    (b) => b.severity === "high",
  ).length;

  if (
    !totalReadyIssues &&
    !highAlerts &&
    (snapshot.collector?.errors.length ||
      status.repositories.some((r) => r.stale || r.gaps?.length))
  ) {
    return makeItem({
      ...measure,
      currentValue: "Incomplete",
      status: "pending",
      detail: "Refresh after collection succeeds before confirming zero.",
    });
  }
  if (totalReadyIssues === 0 && highAlerts === 0) {
    return makeItem({
      ...measure,
      currentValue: "0 ready / 0 high alerts",
      status: "pass",
      detail: `${status.summary.repoCount} repos with no ready issues (${status.summary.totalPrs} open PRs)`,
    });
  }

  if (
    highAlerts > 0 ||
    (totalReadyIssues > 0 &&
      totalActiveWip === 0 &&
      status.summary.totalPrs === 0)
  ) {
    return makeItem({
      ...measure,
      currentValue: `${totalReadyIssues} ready / ${highAlerts} high alerts`,
      status: "fail",
      detail: `${status.summary.repoCount} repos, ${totalActiveWip} reported active slots, ${status.summary.totalPrs} open PRs`,
    });
  }

  return makeItem({
    ...measure,
    currentValue: `${totalReadyIssues} ready / ${totalActiveWip} reported active slots`,
    status: "pending",
    detail: `Open work across ${status.summary.repoCount} repos (${status.summary.totalPrs} open PRs)`,
  });
}

/**
 * Build the deterministic 6-KPI Program DoD Scorecard (`control-hub#39`).
 */
export function buildDodScorecard(
  snapshot: NormalizedDashboardSnapshot,
  stages: readonly StageMetricsSummary[],
): DodScorecard {
  const items: readonly DodKpiItem[] = Object.freeze([
    evaluateE2eLeadTime(snapshot),
    evaluatePrCiReliability(snapshot, stages),
    evaluateMergeQueueHealth(snapshot),
    evaluateGithubTokenPeak(snapshot),
    evaluateAutonomousMerge(snapshot),
    evaluateIssueBurndown(snapshot),
  ]);

  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  for (const item of items) {
    if (item.status === "pass") passedCount += 1;
    else if (item.status === "fail") failedCount += 1;
    else pendingCount += 1;
  }
  const overallStatus: DodStatus =
    failedCount > 0 ? "fail" : pendingCount > 0 ? "pending" : "pass";

  return Object.freeze({
    programRef: "control-hub#39",
    passedCount,
    failedCount,
    pendingCount,
    totalCount: items.length,
    overallStatus,
    items,
  });
}
