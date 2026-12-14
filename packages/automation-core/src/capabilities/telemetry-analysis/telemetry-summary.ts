/**
 * Zero-LLM deterministic DORA, Rework, per-stage KPI, and `remediationKind`
 * summary builder matching `schemas/v1/telemetry-summary.schema.json`.
 * Zero I/O.
 */

import {
  REMEDIATION_KINDS,
  type RemediationKind,
} from "#shared/kernel/index.ts";
import { computeKpiRollup, type KpiRunSample } from "./kpi-metrics.ts";

export interface TelemetrySampleExtended extends KpiRunSample {
  readonly failureClass?: string | undefined;
  readonly stopReason?: string | undefined;
  readonly handoffReason?: string | undefined;
  readonly fallbackReason?: string | undefined;
  readonly timestampIso?: string | undefined;
}

export interface TelemetryStageKpi {
  readonly stageId: string;
  readonly runsTotal: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly skipCount: number;
  readonly holdCount: number;
  readonly failureRate: number;
  readonly p95DurationMs: number;
  readonly totalCostUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly quotaStops: number;
  readonly authStops: number;
  readonly maxTurnsStops: number;
  readonly timeoutStops: number;
}

export interface TelemetryRemediationRecommendation {
  readonly id: string;
  readonly stageId: string;
  readonly remediationKind: RemediationKind;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly triggerMetric: string;
  readonly observedValue: number;
  readonly thresholdValue: number;
  readonly summary: string;
}

export interface TelemetrySummaryWindow {
  readonly startIso: string;
  readonly endIso: string;
  readonly lookbackDays: number;
  readonly runsAnalyzed: number;
}

export interface TelemetrySummaryTotals {
  readonly runsTotal: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly skipCount: number;
  readonly holdCount: number;
  readonly p95DurationMs: number;
  readonly totalCostUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly cacheHitRatio: number;
  readonly quotaEventsTotal: number;
  readonly rateLimitStopsTotal: number;
}

export interface TelemetrySummaryDora {
  readonly mergedDeployments: number;
  readonly deploymentFrequencyPerDay: number;
  readonly leadTimeMedianMs: number;
  readonly changeFailureRate: number;
  readonly mttrMedianMs: number;
}

export interface TelemetrySummaryRework {
  readonly reworkRate: number;
  readonly unblockAttemptsTotal: number;
  readonly fixupCommitsTotal: number;
}

export interface TelemetrySummaryV1 {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly repository: string;
  readonly traceparent?: string | undefined;
  readonly window: TelemetrySummaryWindow;
  readonly totals: TelemetrySummaryTotals;
  readonly dora: TelemetrySummaryDora;
  readonly rework: TelemetrySummaryRework;
  readonly stages: readonly TelemetryStageKpi[];
  readonly remediations: readonly TelemetryRemediationRecommendation[];
}

export interface BuildTelemetrySummaryInput {
  readonly samples: readonly TelemetrySampleExtended[];
  readonly repository: string;
  readonly generatedAt: string;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly lookbackDays: number;
  readonly traceparent?: string | undefined;
}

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

function classifyStageRemediations(
  stages: readonly TelemetryStageKpi[],
): TelemetryRemediationRecommendation[] {
  const recommendations: TelemetryRemediationRecommendation[] = [];
  for (const stage of stages) {
    if (
      stage.authStops >= 1 ||
      stage.quotaStops >= 2 ||
      stage.timeoutStops >= 2
    ) {
      const value = stage.authStops + stage.quotaStops + stage.timeoutStops;
      recommendations.push({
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
      recommendations.push({
        id: `rem-skill-${stage.stageId}`,
        stageId: stage.stageId,
        remediationKind: "skill-edit",
        severity: "medium",
        triggerMetric: "maxTurnsStops",
        observedValue: stage.maxTurnsStops,
        thresholdValue: 2,
        summary: `Stage ${stage.stageId} hit max-turns ${stage.maxTurnsStops} time(s); tighten prompt/skill scoping or chunking.`,
      });
    }
    if (stage.runsTotal >= 3 && stage.failureRate >= 0.25) {
      recommendations.push({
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
  }
  return recommendations;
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
