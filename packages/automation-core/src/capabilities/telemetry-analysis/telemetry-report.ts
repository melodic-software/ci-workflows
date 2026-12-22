/**
 * Pure presentation formatters for `telemetry-summary.v1.json` reports and sticky comments.
 * Zero I/O; delegates escaping and collapsible presentation to `#shared/presentation/index.ts`.
 */

import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  renderStickyCard,
} from "#shared/presentation/index.ts";
import type { TelemetrySummaryV1 } from "./telemetry-summary.ts";

function buildStageTableMarkdown(summary: TelemetrySummaryV1): string {
  if (summary.stages.length === 0) {
    return "No stage runs recorded within the lookback window.";
  }
  const rows = summary.stages.map(
    (s) =>
      `| ${escapeMarkdownTableCell(s.stageId)} | ${s.runsTotal} | ${(s.failureRate * 100).toFixed(1)}% | ${s.p95DurationMs} ms | ${s.quotaStops}/${s.maxTurnsStops}/${s.timeoutStops} | ${s.harnessProblemsTotal ?? 0} |`,
  );
  return [
    "| Stage | Runs | Fail Rate | P95 Duration | Quota / MaxTurns / Timeout | Harness Problems |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
  ].join("\n");
}

function buildRemediationsLines(
  summary: TelemetrySummaryV1,
): readonly string[] {
  if (summary.remediations.length === 0) {
    return ["No deterministic remediation thresholds exceeded."];
  }
  return summary.remediations.map(
    (r) =>
      `[${r.severity.toUpperCase()}] (${r.remediationKind}) ${r.stageId}: ${r.summary}`,
  );
}

/** Render a collapsible sticky summary card for `analyze-telemetry` reports. */
export function renderTelemetrySummaryReport(
  summary: TelemetrySummaryV1,
): string {
  const hasCriticalOrHigh = summary.remediations.some(
    (r) => r.severity === "critical" || r.severity === "high",
  );
  const outcome = hasCriticalOrHigh
    ? "action-required"
    : summary.remediations.length > 0
      ? "warn"
      : "pass";
  const overview = [
    `Window: ${summary.window.lookbackDays}d (${summary.window.runsAnalyzed} runs analyzed)`,
    `DORA: ${summary.dora.deploymentFrequencyPerDay}/day, Lead ${summary.dora.leadTimeMedianMs} ms, CFR ${(summary.dora.changeFailureRate * 100).toFixed(1)}%, MTTR ${summary.dora.mttrMedianMs} ms`,
    `Rework: ${(summary.rework.reworkRate * 100).toFixed(1)}% (${summary.rework.unblockAttemptsTotal} unblock, ${summary.rework.fixupCommitsTotal} fixup)`,
    `Cost / Cache: $${summary.totals.totalCostUsd.toFixed(4)} (${(summary.totals.cacheHitRatio * 100).toFixed(1)}% cache hit)`,
  ].join("\n");
  const detailsBody = [overview, "", buildStageTableMarkdown(summary)].join(
    "\n",
  );
  return normalizeEmDashes(
    renderStickyCard({
      capability: "analyze-telemetry",
      heading: "Analyze Repository Telemetry",
      outcome,
      summary: `${summary.window.runsAnalyzed} run(s) across ${summary.window.lookbackDays}d; ${summary.remediations.length} remediation candidate(s)`,
      meta: {
        lookbackDays: summary.window.lookbackDays,
        runsAnalyzed: summary.window.runsAnalyzed,
        remediations: summary.remediations.length,
      },
      bulletItems: buildRemediationsLines(summary),
      detailsSummary: "Telemetry DORA, Rework, and Per-Stage KPIs",
      detailsBody,
    }),
  );
}
