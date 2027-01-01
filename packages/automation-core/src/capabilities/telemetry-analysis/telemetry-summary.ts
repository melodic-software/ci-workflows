import { REMEDIATION_KINDS } from "#shared/kernel/index.ts";
import { sanitizeTelemetryHarnessProblems } from "#shared/telemetry/index.ts";

import { computeKpiRollup, type SemanticClassifierCalibrationSummary } from "./kpi-metrics.ts";
import {
  aggregateHarnessProblems,
  buildHarnessProblemRemediations,
} from "./telemetry-harness-problems.ts";
import type {
  BuildTelemetrySummaryInput,
  TelemetryHarnessProblemGroup,
  TelemetryHarnessProblemsSummary,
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
  TelemetryHarnessProblemGroup,
  TelemetryHarnessProblemsSummary,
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
  readonly rateLimit: boolean;
  readonly auth: boolean;
  readonly maxTurns: boolean;
  readonly timeout: boolean;
} {
  const stop = (sample.stopReason ?? "").trim().toLowerCase();
  const cls = (sample.failureClass ?? "").trim().toLowerCase();
  const handoff = (sample.handoffReason ?? "").trim().toLowerCase();
  const fallback = (sample.fallbackReason ?? "").trim().toLowerCase();
  const rateLimit =
    stop === "rate-limited" ||
    cls === "rate-limit" ||
    handoff === "limit-stop" ||
    fallback === "limit-stop";
  return {
    quota:
      rateLimit ||
      (stop === "budget-exhausted" && cls !== "other" && cls !== "subagent-limit") ||
      handoff === "credit-stop" ||
      fallback === "credit-stop",
    rateLimit,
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
  let harnessProblemsCount = 0;
  for (const sample of entries) {
    const stops = classifyStopBreakdown(sample);
    if (stops.quota) quotaStops += 1;
    if (stops.auth) authStops += 1;
    if (stops.maxTurns) maxTurnsStops += 1;
    if (stops.timeout) timeoutStops += 1;
    const sampleProblems = sanitizeTelemetryHarnessProblems(sample.harnessProblems);
    const sampleCount = Math.max(sample.harnessProblemsCount ?? 0, sampleProblems?.length ?? 0);
    harnessProblemsCount += sampleCount;
  }
  const executed = rollup.runsTotal - rollup.skipCount;
  const failureRate = executed <= 0 ? 0 : Number((rollup.failCount / executed).toFixed(4));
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
    ...(harnessProblemsCount > 0 ? { harnessProblemsCount } : {}),
  };
}

export function computePerStageKpis(
  samples: readonly TelemetrySampleExtended[],
): readonly TelemetryStageKpi[] {
  const byStage = Map.groupBy(samples, (sample) => sample.stageId.trim() || "unknown");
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
  if (stage.authStops >= 1 || stage.quotaStops >= 2 || stage.timeoutStops >= 2) {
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

function buildCalibrationRemediations(
  calibration: SemanticClassifierCalibrationSummary | undefined,
): TelemetryRemediationRecommendation[] {
  if (!calibration) {
    return [];
  }
  const items: TelemetryRemediationRecommendation[] = [];
  for (const axis of calibration.byAxis) {
    if (axis.promotionStatus !== "hold-advisory" || axis.effectiveFalsePositiveRate === null) {
      continue;
    }
    const fpRate = axis.effectiveFalsePositiveRate;
    items.push({
      id: `rem-classifier-fp-${axis.axis}`,
      stageId: "merge-risk-classifier",
      remediationKind: "human-policy",
      severity: fpRate >= calibration.maxEffectiveFpRate * 2 ? "high" : "medium",
      triggerMetric: "effectiveFalsePositiveRate",
      observedValue: fpRate,
      thresholdValue: calibration.maxEffectiveFpRate,
      summary: `Semantic classifier axis ${axis.axis} recorded ${(fpRate * 100).toFixed(1)}% effective FP (${axis.falsePositives}/${axis.resolvedFlaggedTotal}, ${axis.humanOverrideCount} overrides); keep in advisory mode and refine rubric.`,
    });
  }
  return items;
}

export { aggregateHarnessProblems };

export function classifyTelemetryRemediation(params: {
  readonly stages: readonly TelemetryStageKpi[];
  readonly rework: TelemetrySummaryRework;
  readonly holdCount: number;
  readonly semanticClassifierCalibration?: SemanticClassifierCalibrationSummary | undefined;
  readonly harnessProblems?: TelemetryHarnessProblemsSummary | undefined;
}): readonly TelemetryRemediationRecommendation[] {
  const recommendations = [
    ...params.stages.flatMap(buildSingleStageRemediations),
    ...buildCalibrationRemediations(params.semanticClassifierCalibration),
    ...buildHarnessProblemRemediations(params.harnessProblems),
  ];
  const { reworkRate } = params.rework;
  if (reworkRate >= 0.3) {
    recommendations.push({
      id: "rem-detcheck-repo",
      stageId: "repository",
      remediationKind: "deterministic-check",
      severity: reworkRate >= 0.4 ? "high" : "medium",
      triggerMetric: "reworkRate",
      observedValue: reworkRate,
      thresholdValue: 0.3,
      summary: `Repository rework reached ${(reworkRate * 100).toFixed(1)}%; codify recurring failure modes as deterministic checks.`,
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

export function buildTelemetrySummaryV1(input: BuildTelemetrySummaryInput): TelemetrySummaryV1 {
  const safeLookbackDays = Math.max(1, Math.trunc(input.lookbackDays));
  const baseRollup = computeKpiRollup(input.samples, {
    startIso: input.windowStartIso,
    endIso: input.windowEndIso,
    calibrationOptions: input.calibrationOptions,
  });
  const stages = computePerStageKpis(input.samples);
  const quotaEventsTotal = stages.reduce((acc, s) => acc + s.quotaStops, 0);
  const rateLimitStopsTotal = input.samples.filter(
    (sample) => classifyStopBreakdown(sample).rateLimit,
  ).length;
  const totalInputTokens = baseRollup.totalInputTokens;
  const totalCacheReadTokens = baseRollup.totalCacheReadTokens;
  const denomTokens = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatio =
    denomTokens === 0 ? 0 : Number(Math.min(1, totalCacheReadTokens / denomTokens).toFixed(4));
  const dora: TelemetrySummaryDora = {
    mergedDeployments: baseRollup.delivery.mergedDeployments,
    deploymentFrequencyPerDay: Number(
      (baseRollup.delivery.mergedDeployments / safeLookbackDays).toFixed(4),
    ),
    leadTimeMedianMs: baseRollup.delivery.leadTimeMedianMs,
    mttrMedianMs: baseRollup.delivery.mttrMedianMs,
  };
  const harnessProblems = aggregateHarnessProblems(input.samples);
  const remediations = classifyTelemetryRemediation({
    stages,
    rework: baseRollup.rework,
    holdCount: baseRollup.holdCount,
    semanticClassifierCalibration: baseRollup.semanticClassifierCalibration,
    harnessProblems,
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
    ...(baseRollup.semanticClassifierCalibration === undefined
      ? {}
      : { semanticClassifierCalibration: baseRollup.semanticClassifierCalibration }),
    ...(harnessProblems === undefined ? {} : { harnessProblems }),
    stages,
    remediations,
  };
}

function validateRemediations(remediations: unknown, errors: string[]): void {
  if (Array.isArray(remediations)) {
    const validKinds = new Set<string>(REMEDIATION_KINDS);
    for (const rec of remediations) {
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
        errors.push("remediation item must be an object");
        continue;
      }
      const kind = (rec as Record<string, unknown>).remediationKind;
      if (typeof kind !== "string" || !validKinds.has(kind)) {
        errors.push(`invalid remediationKind: ${String(kind)}`);
      }
    }
  } else {
    errors.push("remediations must be an array");
  }
}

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
  if (doc.semanticClassifierCalibration !== undefined) {
    const cal = doc.semanticClassifierCalibration;
    if (
      !cal ||
      typeof cal !== "object" ||
      Array.isArray(cal) ||
      !Array.isArray((cal as Record<string, unknown>).byAxis)
    ) {
      errors.push("semanticClassifierCalibration must be an object with a byAxis array");
    }
  }
  validateRemediations(doc.remediations, errors);
  return { ok: errors.length === 0, errors };
}
