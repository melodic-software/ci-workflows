/**
 * Pure fleet bottleneck ranker and Master Plan v3 §4 KPI rollup analyzer.
 * Zero I/O.
 */

import {
  computeKpiRollup,
  renderKpiRollupMarkdown,
} from "../../../../factory-core/src/index.mjs";
import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.mjs";
import { computeFleetStatus } from "../status/index.mjs";

/** @typedef {import("../../shared/types.js").BottleneckFinding} BottleneckFinding */
/** @typedef {import("../../shared/types.js").BottlenecksReport} BottlenecksReport */
/** @typedef {import("../../shared/types.js").RepoSnapshotInput} RepoSnapshotInput */

const SEVERITY_RANK = { high: 3, medium: 2, low: 1 };

/**
 * Analyze telemetry events and repository snapshots into ranked bottlenecks + KPI rollup.
 * @param {{
 *   readonly events?: readonly Record<string, unknown>[];
 *   readonly repoSnapshots?: readonly RepoSnapshotInput[];
 *   readonly observedAt?: string;
 *   readonly perfBudgetMs?: number;
 * }} input
 * @returns {BottlenecksReport}
 */
export function analyzeBottlenecks(input = {}) {
  const observedAt = input.observedAt ?? new Date().toISOString();
  const events = input.events ?? [];
  const kpiRollup = computeKpiRollup(events, {
    generatedAt: observedAt,
    ...(typeof input.perfBudgetMs === "number"
      ? { perfBudgetMs: input.perfBudgetMs }
      : {}),
  });
  const fleet = computeFleetStatus(input.repoSnapshots ?? [], { observedAt });

  /** @type {BottleneckFinding[]} */
  const findings = [];

  if (
    kpiRollup.e2eLeadTime.p90Ms !== null &&
    kpiRollup.e2eLeadTime.p90Ms > 14_400_000
  ) {
    findings.push(
      Object.freeze({
        id: "kpi-e2e-lead-time",
        category: "lead-time",
        severity: kpiRollup.e2eLeadTime.p90Ms > 86_400_000 ? "high" : "medium",
        summary: `E2E lead time p90 is ${Math.round(kpiRollup.e2eLeadTime.p90Ms / 60_000)}m`,
        metricValue: kpiRollup.e2eLeadTime.p90Ms,
      }),
    );
  }
  if (kpiRollup.workflowSkipRepeat.skipRate > 0.2) {
    findings.push(
      Object.freeze({
        id: "kpi-skip-rate",
        category: "skip-repeat",
        severity: "medium",
        summary: `Workflow skip rate ${(kpiRollup.workflowSkipRepeat.skipRate * 100).toFixed(1)}%`,
        metricValue: kpiRollup.workflowSkipRepeat.skipRate,
      }),
    );
  }
  if (kpiRollup.prCiHoldChurn.ciHoldEvents > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-ci-hold-churn",
        category: "ci-hold-churn",
        severity: kpiRollup.prCiHoldChurn.churnRate >= 1 ? "high" : "medium",
        summary: `${kpiRollup.prCiHoldChurn.ciHoldEvents} CI hold(s), ${kpiRollup.prCiHoldChurn.rechecksAfterHold} recheck(s)`,
        metricValue: kpiRollup.prCiHoldChurn.churnRate,
      }),
    );
  }
  if (kpiRollup.mergeQueue.evictedCount > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-mq-evictions",
        category: "merge-queue",
        severity: kpiRollup.mergeQueue.evictionRate > 0.25 ? "high" : "medium",
        summary: `Merge queue evictions ${(kpiRollup.mergeQueue.evictionRate * 100).toFixed(1)}%`,
        metricValue: kpiRollup.mergeQueue.evictionRate,
      }),
    );
  }
  if (kpiRollup.concurrencySaturation.saturationRate > 0.5) {
    findings.push(
      Object.freeze({
        id: "kpi-concurrency-saturation",
        category: "concurrency",
        severity: "high",
        summary: `Concurrency saturated ${(kpiRollup.concurrencySaturation.saturationRate * 100).toFixed(1)}% of samples`,
        metricValue: kpiRollup.concurrencySaturation.saturationRate,
      }),
    );
  }
  if (kpiRollup.postMergeRevert.revertedMerges > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-post-merge-revert",
        category: "revert-rate",
        severity: "high",
        summary: `${kpiRollup.postMergeRevert.revertedMerges} post-merge revert(s)`,
        metricValue: kpiRollup.postMergeRevert.revertRate,
      }),
    );
  }
  if (kpiRollup.perfBudget.budgetBreaches > 0) {
    findings.push(
      Object.freeze({
        id: "kpi-perf-budget",
        category: "perf-budget",
        severity: "medium",
        summary: `${kpiRollup.perfBudget.budgetBreaches} perf budget breach(es)`,
        metricValue: kpiRollup.perfBudget.budgetBreaches,
      }),
    );
  }

  for (const repo of fleet.repositories) {
    for (const verdict of repo.verdicts) {
      if (verdict.status === "BLOCKED") {
        findings.push(
          Object.freeze({
            id: `pr-blocked-${repo.repository}-${verdict.number}`,
            category: "pr-blocker",
            severity:
              verdict.tier === "conflicts" || verdict.tier === "ci"
                ? "high"
                : "medium",
            repository: repo.repository,
            summary: `PR #${verdict.number} blocked on ${verdict.tier}: ${verdict.reasons.join("; ")}`,
            metricValue: verdict.exitCode,
          }),
        );
      }
    }
  }

  findings.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      b.metricValue - a.metricValue ||
      a.id.localeCompare(b.id),
  );

  return Object.freeze({
    schemaVersion: 1,
    observedAt,
    kpiRollup,
    bottlenecks: Object.freeze(findings),
  });
}

/**
 * Render `BottlenecksReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 * @param {BottlenecksReport} report
 * @param {{ readonly pretty?: boolean; readonly ndjson?: boolean }} [options]
 * @returns {string}
 */
export function renderBottlenecksOutput(report, options = {}) {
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
  return `${lines.join("\n")}\n`;
}
