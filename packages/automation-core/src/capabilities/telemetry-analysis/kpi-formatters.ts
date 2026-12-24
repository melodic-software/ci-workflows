import { normalizeEmDashes } from "#shared/presentation/index.ts";

import type { KpiRollupSummary } from "./kpi-metrics.ts";

/** Serialize a computed KPI rollup as one NDJSON line cleanly without I/O. */
export function formatKpiRollupNdjson(rollup: KpiRollupSummary): string {
  return `${JSON.stringify(rollup)}\n`;
}

/** Render a concise Markdown summary table for DORA, Rework, cost, and duration KPIs. */
export function renderKpiRollupMarkdown(rollup: KpiRollupSummary): string {
  const lines = [
    "### Automation Telemetry Rollup",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Runs Total | ${rollup.runsTotal} |`,
    `| Pass / Fail / Hold | ${rollup.passCount} / ${rollup.failCount} / ${rollup.holdCount} |`,
    `| P95 Duration (ms) | ${rollup.p95DurationMs} |`,
    `| Total Cost (USD) | $${rollup.totalCostUsd.toFixed(4)} |`,
    `| Merged Deployments | ${rollup.delivery.mergedDeployments} |`,
    `| Lead Time Median (ms) | ${rollup.delivery.leadTimeMedianMs} |`,
    `| MTTR Median (ms) | ${rollup.delivery.mttrMedianMs} |`,
    `| Rework Rate | ${(rollup.rework.reworkRate * 100).toFixed(1)}% |`,
  ];
  const cal = rollup.semanticClassifierCalibration;
  if (cal) {
    const fpText =
      cal.effectiveFalsePositiveRate === null
        ? "n/a"
        : `${(cal.effectiveFalsePositiveRate * 100).toFixed(1)}%`;
    lines.push(
      `| Classifier Effective FP Rate | ${fpText} (${cal.falsePositives}/${cal.resolvedFlaggedTotal}, target <${(cal.maxEffectiveFpRate * 100).toFixed(0)}%) |`,
    );
  }
  return normalizeEmDashes(lines.join("\n"));
}
