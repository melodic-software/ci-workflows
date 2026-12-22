/**
 * Zero-LLM deterministic DORA, Rework, per-stage KPI, and `remediationKind`
 * summary builder matching `schemas/v1/telemetry-summary.schema.json`.
 * Zero I/O.
 */

import { REMEDIATION_KINDS } from "#shared/kernel/index.ts";
import { computeKpiRollup } from "./kpi-metrics.ts";
import type {
  BuildTelemetrySummaryInput,
  TelemetryRemediationRecommendation,
  TelemetrySampleExtended,
  TelemetryStageKpi,
  TelemetrySummaryDora,
  TelemetrySummaryRework,
  TelemetrySummaryTotals,
  TelemetrySummaryV1,
  TelemetrySummaryWindow,
} from "./telemetry-summary-types.ts";

export type {
  BuildTelemetrySummaryInput,
  TelemetryRemediationRecommendation,
  TelemetrySampleExtended,
  TelemetryStageKpi,
  TelemetrySummaryDora,
  TelemetrySummaryRework,
  TelemetrySummaryTotals,
  TelemetrySummaryV1,
  TelemetrySummaryWindow,
};

function classifyStopBreakdown(sample: TelemetrySampleExtended): {
  readonly quota: boolean;
  readonly auth: boolean;
  readonly maxTurns: boolean;
  readonly timeout: boolean;
} {
  const stop = (sample.stopReason ?? "").trim().toLowerCase();
  const cls = (sample.failureClass ?? "").trim().toLowerCase();
  const handoff = (sample.handoffReason ?? "").trim().toLowerCase();
  const fallback = (sample.fallbackReason ?? "").trim().toLowerCase();
  return {
    quota:
      stop === "rate-limited" ||
      stop === "budget-exhausted" ||
      cls === "rate-limit" ||
      handoff === "credit-stop" ||
      handoff === "limit-stop" ||
      fallback === "credit-stop" ||
      fallback === "limit-stop",
    auth: stop === "auth-failed" || cls === "auth" || handoff === "auth",
    maxTurns: stop === "max-turns" || cls === "max-turns",
    timeout: stop === "timeout" || cls === "timeout",
  };
}

const MAX_STAGE_HARNESS_PROBLEMS = 10;
const MAX_STAGE_HARNESS_PROBLEM_CHARS = 300;

function sanitizeSummaryProblem(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_STAGE_HARNESS_PROBLEM_CHARS);
}

function extractSampleHarnessProblems(sample: TelemetrySampleExtended): {
  readonly count: number;
  readonly list: readonly string[];
} {
  const list = Array.isArray(sample.harnessProblems)
    ? sample.harnessProblems
        .filter((item): item is string => typeof item === "string")
        .map(sanitizeSummaryProblem)
        .filter((item) => item !== "")
    : [];
  const rawCount =
    typeof sample.harnessProblemsCount === "number" &&
    Number.isFinite(sample.harnessProblemsCount) &&
    sample.harnessProblemsCount >= 0
      ? Math.trunc(sample.harnessProblemsCount)
      : 0;
  return { count: Math.max(rawCount, list.length), list };
}

function collectStageHarnessProblems(
  entries: readonly TelemetrySampleExtended[],
): {
  readonly total: number;
  readonly unique: readonly string[];
} {
  let total = 0;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const sample of entries) {
    const { count, list } = extractSampleHarnessProblems(sample);
    total += count;
    for (const problem of list) {
      if (!seen.has(problem) && unique.length < MAX_STAGE_HARNESS_PROBLEMS) {
        seen.add(problem);
        unique.push(problem);
      }
    }
  }
  return { total, unique };
}

function summarizeStageSamples(
  stageId: string,
  entries: readonly TelemetrySampleExtended[],
): TelemetryStageKpi {
  const rollup = computeKpiRollup(entries);
  let quotaStops = 0;
  let authStops = 0;
  let maxTurnsStops = 0;
  let timeoutStops = 0;
  for (const sample of entries) {
    const stops = classifyStopBreakdown(sample);
    if (stops.quota) quotaStops += 1;
    if (stops.auth) authStops += 1;
    if (stops.maxTurns) maxTurnsStops += 1;
    if (stops.timeout) timeoutStops += 1;
  }
  const problems = collectStageHarnessProblems(entries);
  const executed = rollup.runsTotal - rollup.skipCount;
  const failureRate =
    executed <= 0 ? 0 : Number((rollup.failCount / executed).toFixed(4));
  return {
    stageId,
    runsTotal: rollup.runsTotal,
    passCount: rollup.passCount,
    failCount: rollup.failCount,
    skipCount: rollup.skipCount,
    holdCount: rollup.holdCount,
    failureRate,
    p95DurationMs: rollup.p95DurationMs,
    totalCostUsd: rollup.totalCostUsd,
    totalInputTokens: rollup.totalInputTokens,
    totalOutputTokens: rollup.totalOutputTokens,
    totalCacheReadTokens: rollup.totalCacheReadTokens,
    quotaStops,
    authStops,
    maxTurnsStops,
    timeoutStops,
    harnessProblemsTotal: problems.total,
    ...(problems.unique.length > 0 ? { harnessProblems: problems.unique } : {}),
  };
}

/** Compute deterministic per-stage latency, failure, token, and stop KPIs. */
export function computePerStageKpis(
  samples: readonly TelemetrySampleExtended[],
): readonly TelemetryStageKpi[] {
  const byStage = new Map<string, TelemetrySampleExtended[]>();
  for (const sample of samples) {
    const key = sample.stageId.trim() || "unknown";
    const list = byStage.get(key) ?? [];
    list.push(sample);
    byStage.set(key, list);
  }
  const stages = [...byStage.entries()].map(([stageId, entries]) =>
    summarizeStageSamples(stageId, entries),
  );
  return stages.sort(
    (left, right) =>
      right.failureRate - left.failureRate ||
      right.runsTotal - left.runsTotal ||
      left.stageId.localeCompare(right.stageId),
  );
}

function buildSingleStageRemediations(
  stage: TelemetryStageKpi,
): TelemetryRemediationRecommendation[] {
  const items: TelemetryRemediationRecommendation[] = [];
  if (
    stage.authStops >= 1 ||
    stage.quotaStops >= 2 ||
    stage.timeoutStops >= 2
  ) {
    const value = stage.authStops + stage.quotaStops + stage.timeoutStops;
    items.push({
      id: `rem-harness-${stage.stageId}`,
      stageId: stage.stageId,
      remediationKind: "harness-fix",
      severity: stage.authStops > 0 ? "critical" : "high",
      triggerMetric: "infraStops",
      observedValue: value,
      thresholdValue: 1,
      summary: `Stage ${stage.stageId} recorded ${value} auth/quota/timeout stop(s); audit credential routing and runner timeouts.`,
    });
  }
  if (stage.maxTurnsStops >= 2) {
    items.push({
      id: `rem-maxturns-${stage.stageId}`,
      stageId: stage.stageId,
      remediationKind: "harness-fix",
      severity: "medium",
      triggerMetric: "maxTurnsStops",
      observedValue: stage.maxTurnsStops,
      thresholdValue: 2,
      summary: `Stage ${stage.stageId} hit max-turns ${stage.maxTurnsStops} time(s); audit whether maxTurns is undersized for the task/model or whether partition chunking is needed.`,
    });
  }
  const stageHarnessProblems = stage.harnessProblemsTotal ?? 0;
  if (stageHarnessProblems >= 2) {
    items.push({
      id: `rem-harness-problems-${stage.stageId}`,
      stageId: stage.stageId,
      remediationKind: "harness-fix",
      severity: stageHarnessProblems >= 5 ? "high" : "medium",
      triggerMetric: "harnessProblemsTotal",
      observedValue: stageHarnessProblems,
      thresholdValue: 2,
      summary: `Stage ${stage.stageId} reported ${stageHarnessProblems} harness problem(s); audit runner tools, credentials, and staged context.`,
    });
  }
  if (stage.runsTotal >= 3 && stage.failureRate >= 0.25) {
    items.push({
      id: `rem-regtest-${stage.stageId}`,
      stageId: stage.stageId,
      remediationKind: "regression-test",
      severity: stage.failureRate >= 0.5 ? "high" : "medium",
      triggerMetric: "failureRate",
      observedValue: stage.failureRate,
      thresholdValue: 0.25,
      summary: `Stage ${stage.stageId} failed ${(stage.failureRate * 100).toFixed(1)}% of executed runs; add regression test coverage.`,
    });
  }
  return items;
}

function classifyStageRemediations(
  stages: readonly TelemetryStageKpi[],
): TelemetryRemediationRecommendation[] {
  return stages.flatMap(buildSingleStageRemediations);
}

/** Deterministically classify telemetry anomalies into canonical `remediationKind` recommendations. */
export function classifyTelemetryRemediation(params: {
  readonly stages: readonly TelemetryStageKpi[];
  readonly dora: TelemetrySummaryDora;
  readonly rework: TelemetrySummaryRework;
  readonly holdCount: number;
}): readonly TelemetryRemediationRecommendation[] {
  const recommendations = classifyStageRemediations(params.stages);
  if (
    params.rework.reworkRate >= 0.3 ||
    params.dora.changeFailureRate >= 0.15
  ) {
    const rate = Math.max(
      params.rework.reworkRate,
      params.dora.changeFailureRate,
    );
    recommendations.push({
      id: "rem-detcheck-repo",
      stageId: "repository",
      remediationKind: "deterministic-check",
      severity: rate >= 0.4 ? "high" : "medium",
      triggerMetric:
        params.rework.reworkRate >= params.dora.changeFailureRate
          ? "reworkRate"
          : "changeFailureRate",
      observedValue: rate,
      thresholdValue: 0.15,
      summary: `Repository rework/CFR reached ${(rate * 100).toFixed(1)}%; codify recurring failure modes as deterministic checks.`,
    });
  }
  if (params.holdCount >= 2) {
    recommendations.push({
      id: "rem-policy-repo",
      stageId: "repository",
      remediationKind: "human-policy",
      severity: "low",
      triggerMetric: "holdCount",
      observedValue: params.holdCount,
      thresholdValue: 2,
      summary: `${params.holdCount} run(s) escalated to human hold; review boundary and policy documentation.`,
    });
  }
  return recommendations;
}

/** Build the immutable `telemetry-summary.v1.json` document deterministically without LLM calls. */
export function buildTelemetrySummaryV1(
  input: BuildTelemetrySummaryInput,
): TelemetrySummaryV1 {
  const safeLookbackDays = Math.max(1, Math.trunc(input.lookbackDays));
  const baseRollup = computeKpiRollup(input.samples, {
    startIso: input.windowStartIso,
    endIso: input.windowEndIso,
  });
  const stages = computePerStageKpis(input.samples);
  const quotaEventsTotal = stages.reduce((acc, s) => acc + s.quotaStops, 0);
  const rateLimitStopsTotal = quotaEventsTotal;
  const harnessProblemsTotal = stages.reduce(
    (acc, s) => acc + (s.harnessProblemsTotal ?? 0),
    0,
  );
  const totalInputTokens = baseRollup.totalInputTokens;
  const totalCacheReadTokens = baseRollup.totalCacheReadTokens;
  const denomTokens = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatio =
    denomTokens === 0
      ? 0
      : Number(Math.min(1, totalCacheReadTokens / denomTokens).toFixed(4));
  const dora: TelemetrySummaryDora = {
    mergedDeployments: baseRollup.delivery.mergedDeployments,
    deploymentFrequencyPerDay: Number(
      (baseRollup.delivery.mergedDeployments / safeLookbackDays).toFixed(4),
    ),
    leadTimeMedianMs: baseRollup.delivery.leadTimeMedianMs,
    changeFailureRate: baseRollup.delivery.changeFailureRate,
    mttrMedianMs: baseRollup.delivery.mttrMedianMs,
  };
  const remediations = classifyTelemetryRemediation({
    stages,
    dora,
    rework: baseRollup.rework,
    holdCount: baseRollup.holdCount,
  });
  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    repository: input.repository.trim() || "unknown/repo",
    ...(input.traceparent ? { traceparent: input.traceparent } : {}),
    window: {
      startIso: input.windowStartIso,
      endIso: input.windowEndIso,
      lookbackDays: safeLookbackDays,
      runsAnalyzed: baseRollup.runsTotal,
    },
    totals: {
      runsTotal: baseRollup.runsTotal,
      passCount: baseRollup.passCount,
      failCount: baseRollup.failCount,
      skipCount: baseRollup.skipCount,
      holdCount: baseRollup.holdCount,
      p95DurationMs: baseRollup.p95DurationMs,
      totalCostUsd: baseRollup.totalCostUsd,
      totalInputTokens,
      totalOutputTokens: baseRollup.totalOutputTokens,
      totalCacheReadTokens,
      cacheHitRatio,
      quotaEventsTotal,
      rateLimitStopsTotal,
      harnessProblemsTotal,
    },
    dora,
    rework: baseRollup.rework,
    stages,
    remediations,
  };
}

/** Lightweight structural & enum validator for `telemetry-summary.v1.json`. */
export function validateTelemetrySummaryV1(value: unknown): {
  readonly ok: boolean;
  readonly errors: readonly string[];
} {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["telemetry summary must be a JSON object"] };
  }
  const doc = value as Record<string, unknown>;
  if (doc.schemaVersion !== 1) errors.push("schemaVersion must equal 1");
  if (typeof doc.repository !== "string" || doc.repository.trim() === "") {
    errors.push("repository must be a non-empty string");
  }
  if (!Array.isArray(doc.stages)) errors.push("stages must be an array");
  if (!Array.isArray(doc.remediations)) {
    errors.push("remediations must be an array");
  } else {
    const validKinds = new Set<string>(REMEDIATION_KINDS);
    for (const rec of doc.remediations) {
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
        errors.push("remediation item must be an object");
        continue;
      }
      const kind = (rec as Record<string, unknown>).remediationKind;
      if (typeof kind !== "string" || !validKinds.has(kind)) {
        errors.push(`invalid remediationKind: ${String(kind)}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
