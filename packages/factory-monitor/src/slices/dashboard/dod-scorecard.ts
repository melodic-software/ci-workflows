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
const DOD_TOKEN_PEAK_MAX = 0.5;
const DOD_AUTONOMOUS_MERGE_MIN = 0.98;

function statusTone(status: DodStatus): MetricTone {
  if (status === "pass") return "ok";
  if (status === "fail") return "danger";
  return "neutral";
}

function makeItem(
  id: string,
  label: string,
  target: string,
  currentValue: string,
  status: DodStatus,
  detail: string,
): DodKpiItem {
  return Object.freeze({
    id,
    label,
    target,
    currentValue,
    status,
    tone: statusTone(status),
    detail,
  });
}

function evaluateE2eLeadTime(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const lead = snapshot.bottlenecks.kpiRollup.e2eLeadTime;
  const target = "p50 < 45m / p90 < 3h";
  if (lead.count === 0 || lead.p50Ms === null || lead.p90Ms === null) {
    return makeItem(
      "e2e-lead-time",
      "E2E Lead Time",
      target,
      "Pending (n=0)",
      "pending",
      "Awaiting merged PR lead-time telemetry",
    );
  }
  const pass =
    lead.p50Ms < DOD_E2E_P50_TARGET_MS && lead.p90Ms < DOD_E2E_P90_TARGET_MS;
  return makeItem(
    "e2e-lead-time",
    "E2E Lead Time",
    target,
    `${formatDurationMs(lead.p50Ms)} / ${formatDurationMs(lead.p90Ms)}`,
    pass ? "pass" : "fail",
    `n=${lead.count} merged PRs (target ${target})`,
  );
}

function evaluatePrCiReliability(
  snapshot: NormalizedDashboardSnapshot,
  stages: readonly StageMetricsSummary[],
): DodKpiItem {
  const churn = snapshot.bottlenecks.kpiRollup.prCiHoldChurn;
  const prStage = stages.find((s) => s.id === "pr-pipeline");
  const target = "raw fail < 15% & circular holds 0";

  let rawFailRate: number | null = null;
  let sampleDetail = "";
  if (prStage && prStage.spanCount > 0) {
    rawFailRate = prStage.failureCount / prStage.spanCount;
    sampleDetail = `${prStage.failureCount}/${prStage.spanCount} pipeline runs failed`;
  } else if (churn.totalPrs > 0) {
    rawFailRate = Math.min(1, churn.ciHoldEvents / churn.totalPrs);
    sampleDetail = `${churn.ciHoldEvents}/${churn.totalPrs} PRs held`;
  }

  const hasData =
    rawFailRate !== null ||
    churn.totalPrs > 0 ||
    churn.ciHoldEvents > 0 ||
    churn.rechecksAfterHold > 0;
  if (!hasData) {
    return makeItem(
      "pr-ci-reliability",
      "PR CI Fail & Circular Holds",
      target,
      "Pending (n=0)",
      "pending",
      "Awaiting PR pipeline runs and CI-hold telemetry",
    );
  }

  const circularHolds = churn.rechecksAfterHold;
  const failRatio = rawFailRate ?? 0;
  const pass = failRatio < DOD_PR_CI_FAIL_MAX && circularHolds === 0;
  return makeItem(
    "pr-ci-reliability",
    "PR CI Fail & Circular Holds",
    target,
    `${rawFailRate !== null ? formatPercent(rawFailRate) : "n/a"} fail / ${circularHolds} holds`,
    pass ? "pass" : "fail",
    `${sampleDetail || "CI hold sample recorded"}, ${circularHolds} circular recheck(s)`,
  );
}

function evaluateMergeQueueHealth(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const mq = snapshot.bottlenecks.kpiRollup.mergeQueue;
  const rev = snapshot.bottlenecks.kpiRollup.postMergeRevert;
  const target = "MQ eviction < 5% & main red < 15m/7d";

  if (mq.enqueuedCount === 0 && rev.revertedMerges === 0) {
    return makeItem(
      "merge-queue-health",
      "MQ Eviction & Main Red",
      target,
      "Pending (n=0)",
      "pending",
      "Awaiting merge-queue events and main-branch telemetry",
    );
  }

  const pass =
    mq.evictionRate < DOD_MQ_EVICTION_MAX && rev.revertedMerges === 0;
  return makeItem(
    "merge-queue-health",
    "MQ Eviction & Main Red",
    target,
    `${formatPercent(mq.evictionRate)} evict / ${rev.revertedMerges} reverts`,
    pass ? "pass" : "fail",
    `${mq.evictedCount}/${mq.enqueuedCount} MQ evicted, ${rev.revertedMerges} post-merge revert(s)`,
  );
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
    return makeItem(
      "github-token-peak",
      "GITHUB_TOKEN Peak",
      target,
      "Pending (offline)",
      "pending",
      "No live GitHub API rate-limit budget attached",
    );
  }
  const pass = budget.peakUtilizationRatio < DOD_TOKEN_PEAK_MAX;
  return makeItem(
    "github-token-peak",
    "GITHUB_TOKEN Peak",
    target,
    formatPercent(budget.peakUtilizationRatio),
    pass ? "pass" : "fail",
    `${budget.remaining ?? "n/a"}/${budget.limit ?? "n/a"} remaining, ${budget.notModifiedHits} ETag 304 hits`,
  );
}

function evaluateAutonomousMerge(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const auto = snapshot.bottlenecks.kpiRollup.autonomousMerge;
  const target = ">= 98%";
  if (auto.totalMerges === 0) {
    return makeItem(
      "autonomous-merge-share",
      "Autonomous Merge Share",
      target,
      "Pending (n=0)",
      "pending",
      "Awaiting merged PR autonomy telemetry",
    );
  }
  const pass = auto.autonomousMergeShare >= DOD_AUTONOMOUS_MERGE_MIN;
  return makeItem(
    "autonomous-merge-share",
    "Autonomous Merge Share",
    target,
    formatPercent(auto.autonomousMergeShare),
    pass ? "pass" : "fail",
    `${auto.autonomousMerges}/${auto.totalMerges} autonomous merges`,
  );
}

function evaluateIssueBurndown(
  snapshot: NormalizedDashboardSnapshot,
): DodKpiItem {
  const { status, bottlenecks } = snapshot;
  const target = "0 open ready issues / 0 high blockers";
  if (status.summary.repoCount === 0) {
    return makeItem(
      "issue-burndown",
      "Org Issue Burn-Down",
      target,
      "Pending (0 repos)",
      "pending",
      "No monitored repositories attached yet",
    );
  }

  const totalReadyIssues = status.repositories.reduce(
    (sum, r) => sum + r.openReadyIssues,
    0,
  );
  const totalActiveWip = status.repositories.reduce(
    (sum, r) => sum + r.activeWipSlots,
    0,
  );
  const highBlockers = bottlenecks.bottlenecks.filter(
    (b) => b.severity === "high",
  ).length;

  if (totalReadyIssues === 0 && highBlockers === 0) {
    return makeItem(
      "issue-burndown",
      "Org Issue Burn-Down",
      target,
      "0 ready / 0 high blockers",
      "pass",
      `${status.summary.repoCount} repos drained (${status.summary.totalPrs} open PRs)`,
    );
  }

  if (
    highBlockers > 0 ||
    (totalReadyIssues > 0 &&
      totalActiveWip === 0 &&
      status.summary.totalPrs === 0)
  ) {
    return makeItem(
      "issue-burndown",
      "Org Issue Burn-Down",
      target,
      `${totalReadyIssues} ready / ${highBlockers} high blockers`,
      "fail",
      `${status.summary.repoCount} repos, ${totalActiveWip} active WIP, ${status.summary.totalPrs} open PRs`,
    );
  }

  return makeItem(
    "issue-burndown",
    "Org Issue Burn-Down",
    target,
    `${totalReadyIssues} ready / ${totalActiveWip} WIP`,
    "pending",
    `Actively draining across ${status.summary.repoCount} repos (${status.summary.totalPrs} open PRs)`,
  );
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
