/**
 * Low-cardinality Master Plan v3 §4 KPI rollup calculator and `$0` JSONL persistence.
 */

import {
  appendJsonlRecord,
  type ComputedKpiRollup,
  formatKpiRollupNdjson,
  type KpiRollup,
  readJsonlRecords,
  renderKpiRollupMarkdown,
} from "./kpi-rollup-io.ts";
import {
  classifySpendCategory,
  createSpendBreakdownAccumulator,
  type KpiCategorySpend,
  type KpiCredentialSpend,
  type KpiLaneSpend,
  type KpiModelSpend,
  type KpiSpendByCategory,
  type KpiSpendCategory,
  type KpiWasteSummary,
} from "./kpi-spend-breakdown.ts";
import { selectPerfBudgetEvents } from "./perf-budget-dedupe.ts";

export {
  appendJsonlRecord,
  type ComputedKpiRollup,
  classifySpendCategory,
  formatKpiRollupNdjson,
  type KpiCategorySpend,
  type KpiCredentialSpend,
  type KpiLaneSpend,
  type KpiModelSpend,
  type KpiRollup,
  type KpiSpendByCategory,
  type KpiSpendCategory,
  type KpiWasteSummary,
  readJsonlRecords,
  renderKpiRollupMarkdown,
  selectPerfBudgetEvents,
};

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

function readCleanId(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function readFirstId(
  ev: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const id = readCleanId(ev[key]);
    if (id !== "") return id;
  }
  return "";
}

function readRepoPrefix(ev: Record<string, unknown>): string {
  const raw = readFirstId(ev, ["repository", "repo"]);
  return raw !== "" && raw.toLowerCase() !== "unknown" ? raw : "";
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
): ComputedKpiRollup {
  const perfBudgetMs = options.perfBudgetMs ?? DEFAULT_PERF_BUDGET_MS;
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const leadTimesMs: number[] = [];
  const mqResidencyMs: number[] = [];
  const perfDurationsMs: number[] = [];
  const slotUtilizations: number[] = [];
  const seenRunKeys = new Set<string>();
  const runHasSkip = new Set<string>();
  const runHasNonSkip = new Set<string>();
  const seenExecutionKeys = new Set<string>();
  const repeatedRunKeys = new Set<string>();
  const spendAcc = createSpendBreakdownAccumulator();

  let anonymousRuns = 0;
  let anonymousSkippedRuns = 0;
  let anonymousRepeatRuns = 0;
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
  let totalCacheCreationTokens = 0;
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
      const runId = readCleanId(ev.runId);
      const repoPrefix = readRepoPrefix(ev);
      const workflowRunKey = runId !== "" ? `${repoPrefix}:${runId}` : null;
      const isSkipped = ev.outcome === "skip" || ev.skipped === true;
      if (workflowRunKey !== null) {
        seenRunKeys.add(workflowRunKey);
        if (isSkipped) runHasSkip.add(workflowRunKey);
        else runHasNonSkip.add(workflowRunKey);
      } else {
        anonymousRuns += 1;
        if (isSkipped) anonymousSkippedRuns += 1;
      }

      if (ev.repeated === true) {
        if (workflowRunKey !== null) repeatedRunKeys.add(workflowRunKey);
        else anonymousRepeatRuns += 1;
      }
      if (workflowRunKey !== null) {
        const lane = readCleanId(ev.lane);
        const stage = readCleanId(ev.stage);
        const legOrSpan =
          readFirstId(ev, [
            "legId",
            "leg_id",
            "leg",
            "shard",
            "shardId",
            "shard_id",
          ]) || readFirstId(ev, ["spanId", "span_id"]);
        const executionKey = `${repoPrefix}:${lane}:${runId}:${legOrSpan}:${stage}`;
        if (seenExecutionKeys.has(executionKey)) {
          repeatedRunKeys.add(workflowRunKey);
        }
        seenExecutionKeys.add(executionKey);
      }

      const usage = ev.usage as Record<string, unknown> | undefined;
      let input = 0;
      let output = 0;
      let cacheRead = 0;
      let cacheCreation = nonNegNum(ev.cacheCreationTokens);
      if (usage && typeof usage === "object") {
        input = nonNegNum(usage.input);
        output = nonNegNum(usage.output);
        cacheRead = nonNegNum(usage.cacheRead);
        cacheCreation = nonNegNum(
          usage.cacheCreation ??
            usage.cache_creation_input_tokens ??
            ev.cacheCreationTokens,
        );
        totalInputTokens += input;
        totalOutputTokens += output;
        totalCacheReadTokens += cacheRead;
        totalCacheCreationTokens += cacheCreation;
        const legTokens = input + output;
        if (legTokens > peakLegTokens) peakLegTokens = legTokens;
        if (workflowRunKey !== null) {
          const nextRun = (tokensByRun.get(workflowRunKey) ?? 0) + legTokens;
          tokensByRun.set(workflowRunKey, nextRun);
          if (nextRun > peakRunTokens) peakRunTokens = nextRun;
        } else if (legTokens > peakRunTokens) {
          peakRunTokens = legTokens;
        }
      } else if (cacheCreation > 0) {
        totalCacheCreationTokens += cacheCreation;
      }
      const costUsd = nonNegNum(ev.costUsd);
      totalCostUsd += costUsd;
      spendAcc.record(ev, {
        workflowRunKey,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheCreationTokens: cacheCreation,
        costUsd,
      });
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

  const totalRuns = seenRunKeys.size + anonymousRuns;
  const repeatRuns = repeatedRunKeys.size + anonymousRepeatRuns;
  let skippedRuns = anonymousSkippedRuns;
  for (const key of runHasSkip) {
    if (!runHasNonSkip.has(key)) skippedRuns += 1;
  }
  const breakdowns = spendAcc.finalize();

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
      totalCacheCreationTokens,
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
    spendByCategory: breakdowns.spendByCategory,
    spendByLane: breakdowns.spendByLane,
    spendByCredential: breakdowns.spendByCredential,
    spendByModel: breakdowns.spendByModel,
    wasteSummary: breakdowns.wasteSummary,
  });
}
