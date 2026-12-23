import {
  isPlainObject,
  type SemanticClassifierMode,
  type SemanticClassifierOutcome,
  type SemanticRiskAxis,
} from "#shared/kernel/index.ts";

export const DEFAULT_TRICORDER_MAX_FP_RATE = 0.05;
export const DEFAULT_MIN_CALIBRATION_SAMPLES = 20;

export const SEMANTIC_CALIBRATION_AXES = Object.freeze([
  "intent-change",
  "design-change",
  "security-critical",
  "cost-risk",
] as const);

export type SemanticCalibrationAxis =
  (typeof SEMANTIC_CALIBRATION_AXES)[number];

export const SEMANTIC_CLASSIFIER_PR_RESOLUTIONS = Object.freeze([
  "merged-clean",
  "human-override",
  "human-changes-requested",
  "closed-rejected",
  "reverted-or-incident",
  "pending",
] as const);

export type SemanticClassifierPrResolution =
  (typeof SEMANTIC_CLASSIFIER_PR_RESOLUTIONS)[number];

export type SemanticClassifierPromotionStatus =
  "insufficient-data" | "ready-for-enforcing" | "hold-advisory";

export interface SemanticClassifierCalibrationSample {
  readonly axis: SemanticRiskAxis;
  readonly mode: SemanticClassifierMode;
  readonly verdictStatus: SemanticClassifierOutcome["status"];
  readonly resolution: SemanticClassifierPrResolution;
  readonly confidence?: number | undefined;
  readonly policySelfEdit?: boolean | undefined;
  readonly prNumber?: number | undefined;
}

export interface SemanticClassifierCalibrationOptions {
  readonly maxEffectiveFpRate?: number | undefined;
  readonly minResolvedFlaggedSamples?: number | undefined;
}

export interface SemanticClassifierAxisCalibration {
  readonly axis: SemanticCalibrationAxis;
  readonly evaluatedTotal: number;
  readonly flaggedTotal: number;
  readonly advisoryHoldTotal: number;
  readonly enforcingHoldTotal: number;
  readonly pendingTotal: number;
  readonly resolvedFlaggedTotal: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly trueNegatives: number;
  readonly falseNegatives: number;
  readonly humanOverrideCount: number;
  readonly effectiveFalsePositiveRate: number | null;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly promotionStatus: SemanticClassifierPromotionStatus;
}

export interface SemanticClassifierCalibrationSummary {
  readonly maxEffectiveFpRate: number;
  readonly minResolvedFlaggedSamples: number;
  readonly evaluatedTotal: number;
  readonly skippedTotal: number;
  readonly flaggedTotal: number;
  readonly advisoryHoldTotal: number;
  readonly enforcingHoldTotal: number;
  readonly pendingTotal: number;
  readonly resolvedFlaggedTotal: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly trueNegatives: number;
  readonly falseNegatives: number;
  readonly humanOverrideCount: number;
  readonly effectiveFalsePositiveRate: number | null;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly overallWithinThreshold: boolean | null;
  readonly readyAxes: readonly SemanticCalibrationAxis[];
  readonly blockedAxes: readonly SemanticCalibrationAxis[];
  readonly byAxis: readonly SemanticClassifierAxisCalibration[];
}

const VALID_AXES = new Set<string>([...SEMANTIC_CALIBRATION_AXES, "none"]);
const VALID_CALIBRATION_AXES = new Set<string>(SEMANTIC_CALIBRATION_AXES);
const VALID_MODES = new Set<string>(["off", "advisory", "enforcing"]);
const VALID_VERDICT_STATUSES = new Set<string>([
  "skip",
  "pass",
  "advisory-hold",
  "hold",
]);
const VALID_RESOLUTIONS = new Set<string>(SEMANTIC_CLASSIFIER_PR_RESOLUTIONS);

const NEGATIVE_RESOLUTIONS = new Set<SemanticClassifierPrResolution>([
  "merged-clean",
  "human-override",
]);

interface CalibrationCounts {
  evaluatedTotal: number;
  flaggedTotal: number;
  advisoryHoldTotal: number;
  enforcingHoldTotal: number;
  pendingTotal: number;
  truePositives: number;
  falsePositives: number;
  trueNegatives: number;
  falseNegatives: number;
  humanOverrideCount: number;
}

function createCounts(): CalibrationCounts {
  return {
    evaluatedTotal: 0,
    flaggedTotal: 0,
    advisoryHoldTotal: 0,
    enforcingHoldTotal: 0,
    pendingTotal: 0,
    truePositives: 0,
    falsePositives: 0,
    trueNegatives: 0,
    falseNegatives: 0,
    humanOverrideCount: 0,
  };
}

function recordOutcome(
  counts: CalibrationCounts,
  sample: SemanticClassifierCalibrationSample,
): void {
  counts.evaluatedTotal += 1;
  const flagged =
    sample.verdictStatus === "advisory-hold" || sample.verdictStatus === "hold";
  if (sample.verdictStatus === "advisory-hold") {
    counts.advisoryHoldTotal += 1;
  } else if (sample.verdictStatus === "hold") {
    counts.enforcingHoldTotal += 1;
  }
  if (flagged) {
    counts.flaggedTotal += 1;
  }
  if (sample.resolution === "pending") {
    counts.pendingTotal += 1;
    return;
  }
  const isCleanOutcome = NEGATIVE_RESOLUTIONS.has(sample.resolution);
  if (flagged) {
    if (isCleanOutcome) {
      counts.falsePositives += 1;
      if (sample.resolution === "human-override") {
        counts.humanOverrideCount += 1;
      }
    } else {
      counts.truePositives += 1;
    }
    return;
  }
  if (isCleanOutcome) {
    counts.trueNegatives += 1;
  } else {
    counts.falseNegatives += 1;
  }
}

function roundRatio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) {
    return null;
  }
  return Number((numerator / denominator).toFixed(4));
}

function computeRates(
  counts: CalibrationCounts,
  maxEffectiveFpRate: number,
  minResolvedFlaggedSamples: number,
): {
  readonly resolvedFlaggedTotal: number;
  readonly effectiveFalsePositiveRate: number | null;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly promotionStatus: SemanticClassifierPromotionStatus;
} {
  const resolvedFlaggedTotal = counts.truePositives + counts.falsePositives;
  const effectiveFalsePositiveRate = roundRatio(
    counts.falsePositives,
    resolvedFlaggedTotal,
  );
  const precision = roundRatio(counts.truePositives, resolvedFlaggedTotal);
  const recall = roundRatio(
    counts.truePositives,
    counts.truePositives + counts.falseNegatives,
  );
  let promotionStatus: SemanticClassifierPromotionStatus = "insufficient-data";
  if (resolvedFlaggedTotal >= minResolvedFlaggedSamples) {
    const rawFpRate = counts.falsePositives / resolvedFlaggedTotal;
    promotionStatus =
      rawFpRate < maxEffectiveFpRate ? "ready-for-enforcing" : "hold-advisory";
  }
  return {
    resolvedFlaggedTotal,
    effectiveFalsePositiveRate,
    precision,
    recall,
    promotionStatus,
  };
}

function resolveThresholdOptions(
  options: SemanticClassifierCalibrationOptions,
): {
  readonly maxEffectiveFpRate: number;
  readonly minResolvedFlaggedSamples: number;
} {
  const rawMaxFp = options.maxEffectiveFpRate;
  const maxEffectiveFpRate =
    typeof rawMaxFp === "number" &&
    Number.isFinite(rawMaxFp) &&
    rawMaxFp > 0 &&
    rawMaxFp <= 1
      ? rawMaxFp
      : DEFAULT_TRICORDER_MAX_FP_RATE;
  const rawMinSamples = options.minResolvedFlaggedSamples;
  const minResolvedFlaggedSamples =
    typeof rawMinSamples === "number" &&
    Number.isFinite(rawMinSamples) &&
    rawMinSamples >= 1
      ? Math.trunc(rawMinSamples)
      : DEFAULT_MIN_CALIBRATION_SAMPLES;
  return { maxEffectiveFpRate, minResolvedFlaggedSamples };
}

/** Validate and normalize an untrusted calibration sample record fail-closed. */
export function parseSemanticClassifierCalibrationSample(
  raw: unknown,
): SemanticClassifierCalibrationSample | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const axis = typeof raw.axis === "string" ? raw.axis.trim() : "";
  const mode = typeof raw.mode === "string" ? raw.mode.trim() : "";
  const verdictStatus =
    typeof raw.verdictStatus === "string" ? raw.verdictStatus.trim() : "";
  const resolution =
    typeof raw.resolution === "string" ? raw.resolution.trim() : "";
  if (
    !VALID_AXES.has(axis) ||
    !VALID_MODES.has(mode) ||
    !VALID_VERDICT_STATUSES.has(verdictStatus) ||
    !VALID_RESOLUTIONS.has(resolution)
  ) {
    return null;
  }
  const confidence =
    typeof raw.confidence === "number" &&
    Number.isFinite(raw.confidence) &&
    raw.confidence >= 0 &&
    raw.confidence <= 1
      ? raw.confidence
      : undefined;
  const prNumber =
    typeof raw.prNumber === "number" &&
    Number.isInteger(raw.prNumber) &&
    raw.prNumber > 0
      ? raw.prNumber
      : undefined;
  return Object.freeze({
    axis: axis as SemanticRiskAxis,
    mode: mode as SemanticClassifierMode,
    verdictStatus: verdictStatus as SemanticClassifierOutcome["status"],
    resolution: resolution as SemanticClassifierPrResolution,
    ...(confidence !== undefined ? { confidence } : {}),
    ...(typeof raw.policySelfEdit === "boolean"
      ? { policySelfEdit: raw.policySelfEdit }
      : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
  });
}

/**
 * Compute per-axis and overall Tricorder effective false-positive calibration
 * metrics for `semanticClassifier` verdicts paired with PR resolution outcomes.
 */
export function computeSemanticClassifierCalibration(
  samples: readonly SemanticClassifierCalibrationSample[],
  options: SemanticClassifierCalibrationOptions = {},
): SemanticClassifierCalibrationSummary {
  const { maxEffectiveFpRate, minResolvedFlaggedSamples } =
    resolveThresholdOptions(options);
  const overall = createCounts();
  const perAxis = new Map<SemanticCalibrationAxis, CalibrationCounts>(
    SEMANTIC_CALIBRATION_AXES.map((axis) => [axis, createCounts()]),
  );
  let skippedTotal = 0;

  for (const sample of samples) {
    if (sample.mode === "off" || sample.verdictStatus === "skip") {
      skippedTotal += 1;
      continue;
    }
    recordOutcome(overall, sample);
    if (VALID_CALIBRATION_AXES.has(sample.axis)) {
      const bucket = perAxis.get(sample.axis as SemanticCalibrationAxis);
      if (bucket) {
        recordOutcome(bucket, sample);
      }
    }
  }

  const byAxis: SemanticClassifierAxisCalibration[] =
    SEMANTIC_CALIBRATION_AXES.map((axis) => {
      const counts = perAxis.get(axis) ?? createCounts();
      const rates = computeRates(
        counts,
        maxEffectiveFpRate,
        minResolvedFlaggedSamples,
      );
      return Object.freeze({
        axis,
        ...counts,
        ...rates,
      });
    });

  const overallRates = computeRates(
    overall,
    maxEffectiveFpRate,
    minResolvedFlaggedSamples,
  );
  const overallWithinThreshold =
    overallRates.promotionStatus === "insufficient-data"
      ? null
      : overallRates.promotionStatus === "ready-for-enforcing";
  const readyAxes = byAxis
    .filter((entry) => entry.promotionStatus === "ready-for-enforcing")
    .map((entry) => entry.axis);
  const blockedAxes = byAxis
    .filter((entry) => entry.promotionStatus === "hold-advisory")
    .map((entry) => entry.axis);

  return Object.freeze({
    maxEffectiveFpRate,
    minResolvedFlaggedSamples,
    skippedTotal,
    ...overall,
    resolvedFlaggedTotal: overallRates.resolvedFlaggedTotal,
    effectiveFalsePositiveRate: overallRates.effectiveFalsePositiveRate,
    precision: overallRates.precision,
    recall: overallRates.recall,
    overallWithinThreshold,
    readyAxes: Object.freeze(readyAxes),
    blockedAxes: Object.freeze(blockedAxes),
    byAxis: Object.freeze(byAxis),
  });
}
