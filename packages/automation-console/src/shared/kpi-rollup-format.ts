/**
 * Markdown and NDJSON formatters for console KPI rollups.
 * Zero Node builtins, zero I/O.
 */

import type { KpiRollup } from "./kpi-types.ts";

export function formatKpiRollupNdjson(rollup: KpiRollup): string {
  return `${JSON.stringify({ schemaVersion: 1, kind: "kpi-rollup", rollup })}\n`;
}

export function renderKpiRollupMarkdown(rollup: KpiRollup): string {
  const fmtMs = (v: number | null) =>
    v === null ? "n/a" : `${Math.round(v)} ms`;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  return [
    "### Automation KPI Scorecard",
    "",
    "| KPI | Value |",
    "| --- | --- |",
    `| E2E lead time (p50 / p90) | \`${fmtMs(rollup.e2eLeadTime.p50Ms)}\` / \`${fmtMs(rollup.e2eLeadTime.p90Ms)}\` (n=${rollup.e2eLeadTime.count}) |`,
    `| Workflow skip / repeat rate | \`${pct(rollup.workflowSkipRepeat.skipRate)}\` / \`${pct(rollup.workflowSkipRepeat.repeatRate)}\` (n=${rollup.workflowSkipRepeat.totalRuns}) |`,
    `| PR CI hold churn | \`${rollup.prCiHoldChurn.ciHoldEvents}\` holds, \`${rollup.prCiHoldChurn.rechecksAfterHold}\` rechecks |`,
    `| Merge queue eviction / residency p90 | \`${pct(rollup.mergeQueue.evictionRate)}\` / \`${fmtMs(rollup.mergeQueue.residencyP90Ms)}\` |`,
    `| Concurrency saturation | \`${pct(rollup.concurrencySaturation.saturationRate)}\` (avg util \`${pct(rollup.concurrencySaturation.avgUtilization)}\`) |`,
    `| Token peak usage (leg / run) | \`${rollup.tokenUsage.peakLegTokens}\` / \`${rollup.tokenUsage.peakRunTokens}\` |`,
    `| Autonomous merge share | \`${pct(rollup.autonomousMerge.laneEligibleAutonomousMergeShare)}\` lane-eligible (${rollup.autonomousMerge.laneEligibleAutonomousMerges}/${rollup.autonomousMerge.laneEligibleMerges}); all-PR \`${pct(rollup.autonomousMerge.autonomousMergeShare)}\` (${rollup.autonomousMerge.autonomousMerges}/${rollup.autonomousMerge.totalMerges}) |`,
    `| Post-merge revert rate | \`${pct(rollup.postMergeRevert.revertRate)}\` (${rollup.postMergeRevert.revertedMerges}/${rollup.postMergeRevert.totalMerges}) |`,
    `| Perf budget breaches | \`${rollup.perfBudget.budgetBreaches}\`/${rollup.perfBudget.checksCount} (p95 \`${fmtMs(rollup.perfBudget.p95DurationMs)}\`) |`,
    "",
  ].join("\n");
}
