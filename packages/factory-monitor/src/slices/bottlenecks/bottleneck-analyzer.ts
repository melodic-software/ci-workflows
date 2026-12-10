/**
 * Pure fleet bottleneck ranker and Master Plan v3 §4 KPI rollup analyzer.
 * Zero I/O.
 */

import {
  computeKpiRollup,
  renderKpiRollupMarkdown,
} from "@melodic-software/factory-core";
import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.ts";
import type {
  BottleneckFinding,
  BottlenecksReport,
  RepoMainRedBreakdown,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import { computeFleetStatus } from "../status/index.mjs";
import {
  analyzeRunnerQueueWait,
  collapseDuplicateReasons,
  extractPerfBudgetOffenders,
  RUNNER_QUEUE_WAIT_THRESHOLD_MS,
} from "./perf-offenders.ts";
import {
  buildSpendBreakdownSummary,
  buildWasteBottlenecks,
} from "./spend-bottlenecks.ts";

const SEVERITY_RANK: Readonly<Record<BottleneckFinding["severity"], number>> =
  Object.freeze({ high: 3, medium: 2, low: 1 });

const LEAD_TIME_MEDIUM_MS = 14_400_000;
const LEAD_TIME_HIGH_MS = 86_400_000;
const PR_AGE_LOW_MS = 14_400_000;
const PR_AGE_MEDIUM_MS = 86_400_000;
const PR_AGE_HIGH_MS = 259_200_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MAIN_RED_DOD_LIMIT_MS = 15 * MS_PER_MINUTE;

export interface AnalyzeBottlenecksInput {
  readonly events?: readonly Record<string, unknown>[];
  readonly repoSnapshots?: readonly RepoSnapshotInput[];
  readonly observedAt?: string;
  readonly perfBudgetMs?: number;
  readonly queueWaitThresholdMs?: number;
  readonly mainRedDurationMs?: number | null;
  readonly mainRedByRepo?: readonly RepoMainRedBreakdown[];
}

export interface RenderBottlenecksOptions {
  readonly pretty?: boolean;
  readonly ndjson?: boolean;
}

/**
 * Analyze telemetry events and repository snapshots into ranked bottlenecks + KPI rollup.
 */
export function analyzeBottlenecks(
  input: AnalyzeBottlenecksInput = {},
): BottlenecksReport {
  const observedAt = input.observedAt ?? new Date().toISOString();
  const events = input.events ?? [];
  const kpiRollup = computeKpiRollup(events, {
    generatedAt: observedAt,
    ...(typeof input.perfBudgetMs === "number"
      ? { perfBudgetMs: input.perfBudgetMs }
      : {}),
  });
  const fleet = computeFleetStatus(input.repoSnapshots ?? [], { observedAt });

  const findings: BottleneckFinding[] = [];

  if (
    kpiRollup.e2eLeadTime.p90Ms !== null &&
    kpiRollup.e2eLeadTime.p90Ms > LEAD_TIME_MEDIUM_MS
  ) {
    findings.push(
      Object.freeze({
        id: "kpi-e2e-lead-time",
        category: "lead-time" as const,
        severity:
          kpiRollup.e2eLeadTime.p90Ms > LEAD_TIME_HIGH_MS
            ? ("high" as const)
            : ("medium" as const),
        summary: `E2E lead time p90 is ${Math.round(kpiRollup.e2eLeadTime.p90Ms / MS_PER_MINUTE)}m`,
        metricValue: kpiRollup.e2eLeadTime.p90Ms,
      }),
    );
  }
  if (kpiRollup.workflowSkipRepeat.skipRate > 0.2) {
    findings.push(
      Object.freeze({
        id: "kpi-skip-rate",
        category: "skip-repeat" as const,
        severity: "medium" as const,
        summary: `Workflow skip rate ${(kpiRollup.workflowSkipRepeat.skipRate * 100).toFixed(1)}%`,
        metricValue: kpiRollup.workflowSkipRepeat.skipRate,
      }),
    );
  }
  if (kpiRollup.prCiHoldChurn.ciHoldEvents > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-ci-hold-churn",
        category: "ci-hold-churn" as const,
        severity:
          kpiRollup.prCiHoldChurn.churnRate >= 1
            ? ("high" as const)
            : ("medium" as const),
        summary: `${kpiRollup.prCiHoldChurn.ciHoldEvents} CI hold(s), ${kpiRollup.prCiHoldChurn.rechecksAfterHold} recheck(s)`,
        metricValue: kpiRollup.prCiHoldChurn.churnRate,
      }),
    );
  }
  if (kpiRollup.mergeQueue.evictedCount > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-mq-evictions",
        category: "merge-queue" as const,
        severity:
          kpiRollup.mergeQueue.evictionRate > 0.25
            ? ("high" as const)
            : ("medium" as const),
        summary: `Merge queue evictions ${(kpiRollup.mergeQueue.evictionRate * 100).toFixed(1)}%`,
        metricValue: kpiRollup.mergeQueue.evictionRate,
      }),
    );
  }
  if (kpiRollup.concurrencySaturation.saturationRate > 0.5) {
    findings.push(
      Object.freeze({
        id: "kpi-concurrency-saturation",
        category: "concurrency" as const,
        severity: "high" as const,
        summary: `Concurrency saturated ${(kpiRollup.concurrencySaturation.saturationRate * 100).toFixed(1)}% of samples`,
        metricValue: kpiRollup.concurrencySaturation.saturationRate,
      }),
    );
  }
  if (kpiRollup.postMergeRevert.revertedMerges > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-post-merge-revert",
        category: "revert-rate" as const,
        severity: "high" as const,
        summary: `${kpiRollup.postMergeRevert.revertedMerges} post-merge revert(s)`,
        metricValue: kpiRollup.postMergeRevert.revertRate,
      }),
    );
  }
  if (kpiRollup.perfBudget.budgetBreaches > 0) {
    const threshold = kpiRollup.perfBudget.budgetMs;
    const { repository, topOffenders } = extractPerfBudgetOffenders(
      events,
      threshold,
    );
    const top = topOffenders[0];
    const slowestDetail = top
      ? ` (slowest: ${top.job} in ${top.repository} at ${Math.round(top.durationMs / 1000)}s)`
      : "";
    findings.push(
      Object.freeze({
        id: "kpi-perf-budget",
        category: "perf-budget" as const,
        severity: "medium" as const,
        repository,
        metric: "perfBudget.durationMs",
        threshold,
        topOffenders,
        summary: `${kpiRollup.perfBudget.budgetBreaches} perf budget breach(es)${slowestDetail}`,
        metricValue: kpiRollup.perfBudget.budgetBreaches,
      }),
    );
  }

  const queueWaitThresholdMs =
    typeof input.queueWaitThresholdMs === "number" &&
    Number.isFinite(input.queueWaitThresholdMs) &&
    input.queueWaitThresholdMs > 0
      ? input.queueWaitThresholdMs
      : RUNNER_QUEUE_WAIT_THRESHOLD_MS;
  const queueWait = analyzeRunnerQueueWait(events, queueWaitThresholdMs);
  if (queueWait.summary.sustained) {
    const q = queueWait.summary;
    const p50Sec = Math.round((q.p50Ms ?? 0) / 1000);
    const p95Sec = Math.round((q.p95Ms ?? 0) / 1000);
    const maxSec = Math.round((q.maxMs ?? 0) / 1000);
    const limitMin = Math.round(q.thresholdMs / MS_PER_MINUTE);
    findings.push(
      Object.freeze({
        id: "kpi-runner-queue-wait",
        category: "runner-queue-wait" as const,
        severity: "medium" as const,
        repository: queueWait.repository,
        metric: "runnerQueueWait.p95Ms",
        threshold: q.thresholdMs,
        topOffenders: queueWait.topOffenders,
        summary: `Sustained runner queue wait: ${q.breachCount}/${q.sampleCount} run(s) >${limitMin}m (p50 ${p50Sec}s, p95 ${p95Sec}s, max ${maxSec}s)`,
        metricValue: q.p95Ms ?? q.maxMs ?? 0,
      }),
    );
  }

  const mainRedByRepo = [...(input.mainRedByRepo ?? [])].sort(
    (a, b) =>
      b.durationMs - a.durationMs || a.repository.localeCompare(b.repository),
  );
  const mainRedDurationMs =
    typeof input.mainRedDurationMs === "number" &&
    Number.isFinite(input.mainRedDurationMs) &&
    input.mainRedDurationMs >= 0
      ? Math.round(input.mainRedDurationMs)
      : null;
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
          `${r.repository} ${(r.durationMs / MS_PER_MINUTE).toFixed(1)}m (${r.intervals.length})`,
      )
      .join(", ");
    findings.push(
      Object.freeze({
        id: "kpi-main-red",
        category: "merge-queue" as const,
        severity: "medium" as const,
        repository: repoScope,
        metric: "mainRedDurationMs",
        threshold: MAIN_RED_DOD_LIMIT_MS,
        summary: `Main branch red ${(mainRedDurationMs / MS_PER_MINUTE).toFixed(1)}m/7d: ${repoDetail}`,
        metricValue: mainRedDurationMs,
      }),
    );
  }

  const draftPrKeys = new Set<string>();
  for (const snap of input.repoSnapshots ?? []) {
    const repoKey = `${snap.owner}/${snap.repo}`;
    for (const pr of snap.prs) {
      if (pr.isDraft === true) {
        draftPrKeys.add(`${repoKey}#${pr.number}`);
      }
    }
    const refMs = Date.parse(snap.observedAt || observedAt);
    if (!Number.isFinite(refMs)) continue;
    for (const ts of snap.prTimestamps ?? []) {
      const createdRaw = ts.createdAt ?? ts.updatedAt;
      if (!createdRaw) continue;
      const createdMs = Date.parse(createdRaw);
      if (!Number.isFinite(createdMs)) continue;
      const ageMs = Math.max(0, refMs - createdMs);
      if (ageMs >= PR_AGE_LOW_MS) {
        const hours = Math.round(ageMs / MS_PER_HOUR);
        const ageText =
          hours >= 48 ? `${(hours / 24).toFixed(1)}d` : `${hours}h`;
        const severity: BottleneckFinding["severity"] =
          ageMs >= PR_AGE_HIGH_MS
            ? "high"
            : ageMs >= PR_AGE_MEDIUM_MS
              ? "medium"
              : "low";
        findings.push(
          Object.freeze({
            id: `pr-age-${repoKey}-${ts.number}`,
            category: "pr-age" as const,
            severity,
            repository: repoKey,
            summary: `PR #${ts.number} has been open for ${ageText}`,
            metricValue: ageMs,
          }),
        );
      }
    }
  }

  for (const repo of fleet.repositories) {
    for (const verdict of repo.verdicts) {
      if (verdict.status === "BLOCKED") {
        const isDraft =
          draftPrKeys.has(`${repo.repository}#${verdict.number}`) ||
          verdict.reasons.includes("PR is still a draft");
        const reasonText = collapseDuplicateReasons(verdict.reasons);
        const category = isDraft
          ? ("draft-pr" as const)
          : ("pr-blocker" as const);
        const severity: BottleneckFinding["severity"] = isDraft
          ? "low"
          : verdict.tier === "conflicts" || verdict.tier === "ci"
            ? "high"
            : "medium";
        const prLabel = isDraft
          ? `PR #${verdict.number} (draft)`
          : `PR #${verdict.number}`;
        findings.push(
          Object.freeze({
            id: `pr-blocked-${repo.repository}-${verdict.number}`,
            category,
            severity,
            repository: repo.repository,
            summary: `${prLabel} blocked on ${verdict.tier}: ${reasonText}`,
            metricValue: verdict.exitCode,
          }),
        );
      }
    }
  }

  findings.push(...buildWasteBottlenecks(kpiRollup));

  findings.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      b.metricValue - a.metricValue ||
      a.id.localeCompare(b.id),
  );

  return Object.freeze({
    schemaVersion: 1 as const,
    observedAt,
    kpiRollup,
    bottlenecks: Object.freeze(findings),
    mainRedDurationMs,
    mainRedByRepo: Object.freeze(mainRedByRepo),
    runnerQueueWait: queueWait.summary,
    spendBreakdown: buildSpendBreakdownSummary(kpiRollup),
    wasteSummary: kpiRollup.wasteSummary,
  });
}

/**
 * Render `BottlenecksReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 */
export function renderBottlenecksOutput(
  report: BottlenecksReport,
  options: RenderBottlenecksOptions = {},
): string {
  if (!options.pretty) {
    return formatSchemaJson(
      { kind: "bottlenecks", ...report },
      { ndjson: Boolean(options.ndjson) },
    );
  }
  const lines = [
    renderKpiRollupMarkdown(report.kpiRollup).trimEnd(),
    "",
    "### Active Bottlenecks",
    "",
    "| Severity | Category | Scope | Detail |",
    "| --- | --- | --- | --- |",
  ];
  for (const item of report.bottlenecks) {
    lines.push(
      `| \`${item.severity}\` | \`${item.category}\` | ${escapeTableCell(item.repository ?? "fleet")} | ${escapeTableCell(item.summary)} |`,
    );
  }
  if (report.bottlenecks.length === 0) {
    lines.push("| `none` | `clear` | fleet | No active bottlenecks detected |");
  }
  const perfFinding = report.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget" && (b.topOffenders?.length ?? 0) > 0,
  );
  if (perfFinding?.topOffenders && perfFinding.topOffenders.length > 0) {
    const thresholdSec = Math.round(
      (perfFinding.threshold ?? report.kpiRollup.perfBudget.budgetMs) / 1000,
    );
    lines.push(
      "",
      `#### Perf Budget Top Offenders (>${thresholdSec}s)`,
      "",
      "| Rank | Job | Repository | Duration | URL |",
      "| --- | --- | --- | --- | --- |",
    );
    perfFinding.topOffenders.forEach((offender, idx) => {
      lines.push(
        `| #${idx + 1} | \`${escapeTableCell(offender.job)}\` | ${escapeTableCell(offender.repository)} | ${Math.round(offender.durationMs / 1000)}s | ${escapeTableCell(offender.url ?? "n/a")} |`,
      );
    });
  }
  return `${lines.join("\n")}\n`;
}
