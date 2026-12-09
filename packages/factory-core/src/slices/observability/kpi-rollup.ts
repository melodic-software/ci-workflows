/**
 * Low-cardinality Master Plan v3 §4 KPI rollup calculator and `$0` JSONL persistence.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { selectPerfBudgetEvents } from "./perf-budget-dedupe.ts";

export { selectPerfBudgetEvents };

const DEFAULT_PERF_BUDGET_MS = 300_000;

/**
 * Compute deterministic nearest-rank percentile on finite numbers.
 */
export function computePercentile(
  values: readonly number[],
  p: number,
): number | null {
  const clean = values
    .filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const clamped = Math.max(0, Math.min(100, p));
  const rank = Math.max(
    0,
    Math.min(clean.length - 1, Math.ceil((clamped / 100) * clean.length) - 1),
  );
  return clean[rank] ?? null;
}

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

function nonNegNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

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
}

/**
 * Compute Master Plan v3 §4 scorecard KPI rollups from structured telemetry events.
 */
export function computeKpiRollup(
  events: readonly Record<string, unknown>[],
  options: {
    readonly perfBudgetMs?: number;
    readonly generatedAt?: string;
  } = {},
): KpiRollup {
  const perfBudgetMs = options.perfBudgetMs ?? DEFAULT_PERF_BUDGET_MS;
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const leadTimesMs: number[] = [];
  const mqResidencyMs: number[] = [];
  const perfDurationsMs: number[] = [];
  const slotUtilizations: number[] = [];
  const runKeys = new Set<string>();

  let totalRuns = 0;
  let skippedRuns = 0;
  let repeatRuns = 0;
  let totalPrs = 0;
  let ciHoldEvents = 0;
  let rechecksAfterHold = 0;
  let enqueuedCount = 0;
  let evictedCount = 0;
  let maxActiveSlots = 0;
  let maxConcurrentSeen = 0;
  let saturatedCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let peakLegTokens = 0;
  let peakRunTokens = 0;
  let totalCostUsd = 0;
  let totalMerges = 0;
  let autonomousMerges = 0;
  let laneEligibleMerges = 0;
  let laneEligibleAutonomousMerges = 0;
  let humanAuthoredMerges = 0;
  let revertedMerges = 0;
  let perfBudgetBreaches = 0;

  const tokensByRun = new Map<string, number>();

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    if (kind === "lane-outcome" || kind === "workflow-run") {
      totalRuns += 1;
      if (ev.outcome === "skip" || ev.skipped === true) skippedRuns += 1;
      if (ev.repeated === true) repeatRuns += 1;
      const runKey =
        ev.runId !== undefined ? `${String(ev.lane ?? "")}:${ev.runId}` : null;
      if (runKey) {
        if (runKeys.has(runKey) && ev.repeated !== true) repeatRuns += 1;
        runKeys.add(runKey);
      }
      const usage = ev.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        const input = nonNegNum(usage.input);
        const output = nonNegNum(usage.output);
        const cacheRead = nonNegNum(usage.cacheRead);
        totalInputTokens += input;
        totalOutputTokens += output;
        totalCacheReadTokens += cacheRead;
        const legTokens = input + output;
        if (legTokens > peakLegTokens) peakLegTokens = legTokens;
        if (runKey) {
          const nextRun = (tokensByRun.get(runKey) ?? 0) + legTokens;
          tokensByRun.set(runKey, nextRun);
          if (nextRun > peakRunTokens) peakRunTokens = nextRun;
        } else if (legTokens > peakRunTokens) {
          peakRunTokens = legTokens;
        }
      }
      totalCostUsd += nonNegNum(ev.costUsd);
    } else if (kind === "e2e-lead-time") {
      if (typeof ev.leadTimeMs === "number" && ev.leadTimeMs >= 0) {
        leadTimesMs.push(ev.leadTimeMs);
      }
    } else if (kind === "pr-ci-hold") {
      totalPrs += 1;
      ciHoldEvents += nonNegNum(ev.holdCount ?? (ev.held === true ? 1 : 0));
      rechecksAfterHold += nonNegNum(ev.recheckCount);
    } else if (kind === "merge-queue") {
      enqueuedCount += 1;
      if (ev.evicted === true) evictedCount += 1;
      if (typeof ev.residencyMs === "number" && ev.residencyMs >= 0) {
        mqResidencyMs.push(ev.residencyMs);
      }
    } else if (kind === "concurrency-sample") {
      const active = nonNegNum(ev.activeSlots);
      const maxC = Math.max(1, nonNegNum(ev.maxConcurrent || 1));
      if (active > maxActiveSlots) maxActiveSlots = active;
      if (maxC > maxConcurrentSeen) maxConcurrentSeen = maxC;
      slotUtilizations.push(Math.min(1, active / maxC));
      if (active >= maxC) saturatedCount += 1;
    } else if (kind === "pr-merge") {
      totalMerges += 1;
      const isHumanAuthored =
        ev.humanAuthored === true || ev.laneEligible === false;
      const isAutonomous =
        ev.autonomous === true && ev.manualIntervention !== true;
      if (isAutonomous) autonomousMerges += 1;
      if (isHumanAuthored) {
        humanAuthoredMerges += 1;
      } else {
        laneEligibleMerges += 1;
        if (isAutonomous) laneEligibleAutonomousMerges += 1;
      }
      if (ev.reverted === true) revertedMerges += 1;
    }
  }

  for (const ev of selectPerfBudgetEvents(events)) {
    const kind = typeof ev.kind === "string" ? ev.kind : "";
    if (kind === "perf-check") {
      const d = nonNegNum(ev.durationMs);
      perfDurationsMs.push(d);
      if (d > nonNegNum(ev.budgetMs || perfBudgetMs)) perfBudgetBreaches += 1;
    } else if (typeof ev.durationMs === "number" && ev.durationMs >= 0) {
      perfDurationsMs.push(ev.durationMs);
      if (ev.durationMs > perfBudgetMs) perfBudgetBreaches += 1;
    }
  }

  const avgUtilization =
    slotUtilizations.length === 0
      ? 0
      : Math.round(
          (slotUtilizations.reduce((a, b) => a + b, 0) /
            slotUtilizations.length) *
            10_000,
        ) / 10_000;

  return Object.freeze({
    schemaVersion: 1 as const,
    generatedAt,
    e2eLeadTime: Object.freeze({
      count: leadTimesMs.length,
      p50Ms: computePercentile(leadTimesMs, 50),
      p90Ms: computePercentile(leadTimesMs, 90),
      minMs: leadTimesMs.length > 0 ? Math.min(...leadTimesMs) : null,
      maxMs: leadTimesMs.length > 0 ? Math.max(...leadTimesMs) : null,
    }),
    workflowSkipRepeat: Object.freeze({
      totalRuns,
      skippedRuns,
      skipRate: ratio(skippedRuns, totalRuns),
      repeatRuns,
      repeatRate: ratio(repeatRuns, totalRuns),
    }),
    prCiHoldChurn: Object.freeze({
      totalPrs,
      ciHoldEvents,
      rechecksAfterHold,
      churnRate: ratio(ciHoldEvents + rechecksAfterHold, Math.max(1, totalPrs)),
    }),
    mergeQueue: Object.freeze({
      enqueuedCount,
      evictedCount,
      evictionRate: ratio(evictedCount, enqueuedCount),
      residencyP50Ms: computePercentile(mqResidencyMs, 50),
      residencyP90Ms: computePercentile(mqResidencyMs, 90),
    }),
    concurrencySaturation: Object.freeze({
      samples: slotUtilizations.length,
      maxActiveSlots,
      maxConcurrent: maxConcurrentSeen,
      avgUtilization,
      saturatedCount,
      saturationRate: ratio(saturatedCount, slotUtilizations.length),
    }),
    tokenUsage: Object.freeze({
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      peakLegTokens,
      peakRunTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    }),
    autonomousMerge: Object.freeze({
      totalMerges,
      autonomousMerges,
      humanAssistedMerges: totalMerges - autonomousMerges,
      autonomousMergeShare: ratio(autonomousMerges, totalMerges),
      laneEligibleMerges,
      laneEligibleAutonomousMerges,
      laneEligibleManualMerges:
        laneEligibleMerges - laneEligibleAutonomousMerges,
      humanAuthoredMerges,
      laneEligibleAutonomousMergeShare: ratio(
        laneEligibleAutonomousMerges,
        laneEligibleMerges,
      ),
    }),
    postMergeRevert: Object.freeze({
      totalMerges,
      revertedMerges,
      revertRate: ratio(revertedMerges, totalMerges),
    }),
    perfBudget: Object.freeze({
      checksCount: perfDurationsMs.length,
      budgetBreaches: perfBudgetBreaches,
      maxDurationMs:
        perfDurationsMs.length > 0 ? Math.max(...perfDurationsMs) : null,
      p95DurationMs: computePercentile(perfDurationsMs, 95),
      budgetMs: perfBudgetMs,
    }),
  });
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
