import {
  computeSemanticClassifierCalibration,
  type SemanticClassifierCalibrationOptions,
  type SemanticClassifierCalibrationSample,
  type SemanticClassifierCalibrationSummary,
} from "./classifier-calibration.ts";

export {
  computeSemanticClassifierCalibration,
  DEFAULT_MIN_CALIBRATION_SAMPLES,
  DEFAULT_TRICORDER_MAX_FP_RATE,
  parseSemanticClassifierCalibrationSample,
  SEMANTIC_CALIBRATION_AXES,
  SEMANTIC_CLASSIFIER_PR_RESOLUTIONS,
  type SemanticCalibrationAxis,
  type SemanticClassifierAxisCalibration,
  type SemanticClassifierCalibrationOptions,
  type SemanticClassifierCalibrationSample,
  type SemanticClassifierCalibrationSummary,
  type SemanticClassifierPromotionStatus,
  type SemanticClassifierPrResolution,
} from "./classifier-calibration.ts";

export interface KpiRunSample {
  readonly runId: string;
  readonly stageId: string;
  readonly status: "pass" | "fail" | "skip" | "hold";
  readonly durationMs: number;
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly mergedDeployment?: boolean;
  readonly leadTimeMs?: number;
  readonly recoveryTimeMs?: number;
  readonly unblockAttempt?: boolean;
  readonly fixupCommitCount?: number;
  readonly semanticClassifier?: SemanticClassifierCalibrationSample | undefined;
}

export interface DoraDeliverySummary {
  readonly mergedDeployments: number;
  readonly leadTimeMedianMs: number;
  readonly mttrMedianMs: number;
}

export interface ReworkSummary {
  readonly reworkRate: number;
  readonly unblockAttemptsTotal: number;
  readonly fixupCommitsTotal: number;
}

export interface KpiRollupSummary {
  readonly windowStartIso?: string;
  readonly windowEndIso?: string;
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
  readonly delivery: DoraDeliverySummary;
  readonly rework: ReworkSummary;
  readonly semanticClassifierCalibration?:
    | SemanticClassifierCalibrationSummary
    | undefined;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return Math.round((left + right) / 2);
}

function computePercentile95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1,
  );
  return sorted[index] ?? 0;
}

/** Purely compute DORA delivery and recovery metrics across telemetry samples. */
export function computeDoraMetrics(
  samples: readonly KpiRunSample[],
): DoraDeliverySummary {
  const deployments = samples.filter((sample) =>
    Boolean(sample.mergedDeployment),
  );
  const mergedDeployments = deployments.length;
  const leadTimes = deployments
    .map((sample) => sample.leadTimeMs)
    .filter(
      (value): value is number => value !== undefined && Number.isFinite(value),
    );
  const recoveryTimes = samples
    .map((sample) => sample.recoveryTimeMs)
    .filter(
      (value): value is number => value !== undefined && Number.isFinite(value),
    );

  return {
    mergedDeployments,
    leadTimeMedianMs: computeMedian(leadTimes),
    mttrMedianMs: computeMedian(recoveryTimes),
  };
}

/** Purely compute rework metrics (unblock retries + fixup commit churn). */
export function computeReworkMetrics(
  samples: readonly KpiRunSample[],
): ReworkSummary {
  let unblockAttemptsTotal = 0;
  let fixupCommitsTotal = 0;
  let reworkedRuns = 0;

  for (const sample of samples) {
    const fixups = Math.max(0, Math.trunc(sample.fixupCommitCount ?? 0));
    fixupCommitsTotal += fixups;
    if (sample.unblockAttempt) {
      unblockAttemptsTotal += 1;
    }
    if (sample.unblockAttempt || fixups > 0) {
      reworkedRuns += 1;
    }
  }

  return {
    reworkRate:
      samples.length === 0
        ? 0
        : Number((reworkedRuns / samples.length).toFixed(4)),
    unblockAttemptsTotal,
    fixupCommitsTotal,
  };
}

/**
 * Pure 0-I/O KPI aggregator over execution telemetry records returning
 * pass/fail counts, P95 duration, cost, tokens, DORA delivery, rework,
 * and optional `semanticClassifier` Tricorder FP-calibration metrics.
 */
export function computeKpiRollup(
  samples: readonly KpiRunSample[],
  window: {
    readonly startIso?: string;
    readonly endIso?: string;
    readonly calibrationOptions?:
      | SemanticClassifierCalibrationOptions
      | undefined;
  } = {},
): KpiRollupSummary {
  let passCount = 0;
  let failCount = 0;
  let skipCount = 0;
  let holdCount = 0;
  let totalCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  const durations: number[] = [];
  const classifierSamples: SemanticClassifierCalibrationSample[] = [];

  for (const sample of samples) {
    switch (sample.status) {
      case "pass":
        passCount += 1;
        break;
      case "fail":
        failCount += 1;
        break;
      case "skip":
        skipCount += 1;
        break;
      case "hold":
        holdCount += 1;
        break;
    }
    durations.push(Math.max(0, sample.durationMs));
    totalCostUsd += Math.max(0, sample.costUsd);
    totalInputTokens += Math.max(0, Math.trunc(sample.inputTokens));
    totalOutputTokens += Math.max(0, Math.trunc(sample.outputTokens));
    totalCacheReadTokens += Math.max(0, Math.trunc(sample.cacheReadTokens));
    if (sample.semanticClassifier !== undefined) {
      classifierSamples.push(sample.semanticClassifier);
    }
  }

  const semanticClassifierCalibration =
    classifierSamples.length > 0
      ? computeSemanticClassifierCalibration(
          classifierSamples,
          window.calibrationOptions,
        )
      : undefined;

  return {
    ...(window.startIso === undefined
      ? {}
      : { windowStartIso: window.startIso }),
    ...(window.endIso === undefined ? {} : { windowEndIso: window.endIso }),
    runsTotal: samples.length,
    passCount,
    failCount,
    skipCount,
    holdCount,
    p95DurationMs: computePercentile95(durations),
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    delivery: computeDoraMetrics(samples),
    rework: computeReworkMetrics(samples),
    ...(semanticClassifierCalibration === undefined
      ? {}
      : { semanticClassifierCalibration }),
  };
}
