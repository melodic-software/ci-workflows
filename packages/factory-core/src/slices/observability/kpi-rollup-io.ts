/**
 * KPI rollup type contracts, Markdown/NDJSON formatters, and `$0` JSONL I/O helpers.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  KpiCredentialSpend,
  KpiLaneSpend,
  KpiModelSpend,
  KpiSpendByCategory,
  KpiWasteSummary,
} from "./kpi-spend-breakdown.ts";

export interface KpiRollup {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly e2eLeadTime: {
    readonly count: number;
    readonly p50Ms: number | null;
    readonly p90Ms: number | null;
    readonly minMs: number | null;
    readonly maxMs: number | null;
  };
  readonly workflowSkipRepeat: {
    readonly totalRuns: number;
    readonly skippedRuns: number;
    readonly skipRate: number;
    readonly repeatRuns: number;
    readonly repeatRate: number;
  };
  readonly prCiHoldChurn: {
    readonly totalPrs: number;
    readonly ciHoldEvents: number;
    readonly rechecksAfterHold: number;
    readonly churnRate: number;
  };
  readonly mergeQueue: {
    readonly enqueuedCount: number;
    readonly evictedCount: number;
    readonly evictionRate: number;
    readonly residencyP50Ms: number | null;
    readonly residencyP90Ms: number | null;
  };
  readonly concurrencySaturation: {
    readonly samples: number;
    readonly maxActiveSlots: number;
    readonly maxConcurrent: number;
    readonly avgUtilization: number;
    readonly saturatedCount: number;
    readonly saturationRate: number;
  };
  readonly tokenUsage: {
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly totalCacheReadTokens: number;
    readonly totalCacheCreationTokens?: number;
    readonly peakLegTokens: number;
    readonly peakRunTokens: number;
    readonly totalCostUsd: number;
  };
  readonly autonomousMerge: {
    readonly totalMerges: number;
    readonly autonomousMerges: number;
    readonly humanAssistedMerges: number;
    readonly autonomousMergeShare: number;
    readonly laneEligibleMerges: number;
    readonly laneEligibleAutonomousMerges: number;
    readonly laneEligibleManualMerges: number;
    readonly humanAuthoredMerges: number;
    readonly laneEligibleAutonomousMergeShare: number;
  };
  readonly postMergeRevert: {
    readonly totalMerges: number;
    readonly revertedMerges: number;
    readonly revertRate: number;
  };
  readonly perfBudget: {
    readonly checksCount: number;
    readonly budgetBreaches: number;
    readonly maxDurationMs: number | null;
    readonly p95DurationMs: number | null;
    readonly budgetMs: number;
  };
  readonly spendByCategory?: KpiSpendByCategory;
  readonly spendByLane?: readonly KpiLaneSpend[];
  readonly spendByCredential?: Readonly<Record<string, KpiCredentialSpend>>;
  readonly spendByModel?: Readonly<Record<string, KpiModelSpend>>;
  readonly wasteSummary?: KpiWasteSummary;
}

export interface ComputedKpiRollup extends KpiRollup {
  readonly tokenUsage: KpiRollup["tokenUsage"] & {
    readonly totalCacheCreationTokens: number;
  };
  readonly spendByCategory: KpiSpendByCategory;
  readonly spendByLane: readonly KpiLaneSpend[];
  readonly spendByCredential: Readonly<Record<string, KpiCredentialSpend>>;
  readonly spendByModel: Readonly<Record<string, KpiModelSpend>>;
  readonly wasteSummary: KpiWasteSummary;
}

export function formatKpiRollupNdjson(rollup: KpiRollup): string {
  return `${JSON.stringify({ schemaVersion: 1, kind: "kpi-rollup", rollup })}\n`;
}

export function renderKpiRollupMarkdown(rollup: KpiRollup): string {
  const fmtMs = (v: number | null) =>
    v === null ? "n/a" : `${Math.round(v)} ms`;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  return [
    "### Factory KPI Scorecard (Master Plan v3 §4)",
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

export function appendJsonlRecord(filePath: string, record: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

export function readJsonlRecords(filePath: string): Record<string, unknown>[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      out.push(parsed as Record<string, unknown>);
    }
  }
  return out;
}
