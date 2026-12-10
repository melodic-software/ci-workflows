/**
 * Pure spend-breakdown projection and waste/loop bottleneck diagnostics for `slices/bottlenecks`.
 * Zero I/O.
 */

import type { ComputedKpiRollup } from "@melodic-software/factory-core";
import type {
  BottleneckFinding,
  SpendBreakdownSummary,
} from "../../shared/types.ts";

const WASTE_HIGH_COUNT_THRESHOLD = 3;
const WASTE_HIGH_COST_USD = 5;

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

/**
 * Emit bottleneck diagnostics when non-zero `max-turns` loops or fallback handoff
 * leaks are detected in the KPI rollup waste summary.
 */
export function buildWasteBottlenecks(
  kpiRollup: ComputedKpiRollup,
): readonly BottleneckFinding[] {
  const findings: BottleneckFinding[] = [];
  const waste = kpiRollup.wasteSummary;

  if (waste.maxTurnsCount > 0) {
    const topLanes = kpiRollup.spendByLane
      .filter((lane) => lane.maxTurnsCount > 0)
      .slice(0, 3)
      .map((lane) => `${lane.lane} (${lane.maxTurnsCount})`)
      .join(", ");
    const laneSuffix = topLanes ? `; lanes: ${topLanes}` : "";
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
        metric: "wasteSummary.maxTurnsCount",
        summary: `${waste.maxTurnsCount} run(s) hit max-turns ($${waste.maxTurnsCostUsd.toFixed(2)} wasted${laneSuffix})`,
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
