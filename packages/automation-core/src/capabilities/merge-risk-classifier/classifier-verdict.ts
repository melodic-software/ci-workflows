/**
 * Pure SHA-bound semantic classifier output validation and mode-aware gate evaluation.
 * Zero Node builtins, zero I/O.
 */

import type {
  SemanticClassifierMode,
  SemanticClassifierOutcome,
  SemanticClassifierVerdictRecord,
  SemanticRiskAxis,
} from "#shared/kernel/index.ts";

const SHA40_RE = /^[0-9a-f]{40}$/u;
const VALID_AXES = new Set<SemanticRiskAxis>([
  "intent-change",
  "design-change",
  "security-critical",
  "cost-risk",
  "none",
]);

export interface ValidateSemanticClassifierOutputParams {
  readonly raw: unknown;
  readonly expectedHeadSha: string;
}

export type SemanticClassifierValidationResult =
  | {
      readonly ok: true;
      readonly verdict: SemanticClassifierVerdictRecord;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface EvaluateSemanticClassifierGateParams {
  readonly mode: SemanticClassifierMode;
  readonly expectedHeadSha: string;
  readonly rawOutput?: unknown;
  readonly confidenceThreshold?: number | undefined;
  readonly policySelfEdit?: boolean | undefined;
  readonly breakGlassEligible?: boolean | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failValidation(reason: string): SemanticClassifierValidationResult {
  return Object.freeze({ ok: false, reason });
}

function parseEvidencePaths(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function validateScalarFields(raw: Record<string, unknown>): string | null {
  if (typeof raw.humanReviewRequired !== "boolean") {
    return "humanReviewRequired must be boolean";
  }
  if (
    typeof raw.axis !== "string" ||
    !VALID_AXES.has(raw.axis as SemanticRiskAxis)
  ) {
    return `invalid semantic risk axis "${String(raw.axis ?? "")}"`;
  }
  const confidence = raw.confidence;
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  ) {
    return "confidence must be a finite number in [0, 1]";
  }
  if (typeof raw.scopeDeltaChanged !== "boolean") {
    return "scopeDeltaChanged must be boolean";
  }
  return null;
}

/** Validate structured semantic classifier JSON and enforce exact 40-hex SHA binding. */
export function validateSemanticClassifierOutput(
  params: ValidateSemanticClassifierOutputParams,
): SemanticClassifierValidationResult {
  const expectedSha = params.expectedHeadSha.trim().toLowerCase();
  if (!SHA40_RE.test(expectedSha)) {
    return failValidation("expectedHeadSha must be a 40-hex commit SHA");
  }
  if (!isPlainRecord(params.raw)) {
    return failValidation(
      "semantic classifier output is missing or not a JSON object",
    );
  }
  const headSha =
    typeof params.raw.head_sha === "string"
      ? params.raw.head_sha.trim().toLowerCase()
      : "";
  if (headSha !== expectedSha) {
    return failValidation(
      `semantic classifier head_sha mismatch (expected ${expectedSha.slice(0, 12)}, got ${headSha.slice(0, 12) || "missing"})`,
    );
  }
  const fieldError = validateScalarFields(params.raw);
  if (fieldError) {
    return failValidation(fieldError);
  }
  const rationale =
    typeof params.raw.rationale === "string" ? params.raw.rationale.trim() : "";
  if (rationale === "") {
    return failValidation("rationale must be a non-empty string");
  }

  return Object.freeze({
    ok: true,
    verdict: Object.freeze({
      head_sha: headSha,
      humanReviewRequired: params.raw.humanReviewRequired as boolean,
      axis: params.raw.axis as SemanticRiskAxis,
      confidence: params.raw.confidence as number,
      scopeDeltaChanged: params.raw.scopeDeltaChanged as boolean,
      breakGlassApproved:
        typeof params.raw.breakGlassApproved === "boolean"
          ? params.raw.breakGlassApproved
          : false,
      rationale,
      evidencePaths: parseEvidencePaths(params.raw.evidencePaths),
    }),
  });
}

function holdStatusForMode(
  mode: SemanticClassifierMode,
): "hold" | "advisory-hold" {
  return mode === "enforcing" ? "hold" : "advisory-hold";
}

function evaluateValidatedVerdict(params: {
  readonly mode: SemanticClassifierMode;
  readonly verdict: SemanticClassifierVerdictRecord;
  readonly threshold: number;
  readonly policySelfEdit: boolean;
  readonly breakGlassEligible: boolean;
}): SemanticClassifierOutcome {
  const { mode, verdict, threshold, policySelfEdit, breakGlassEligible } =
    params;
  if (policySelfEdit) {
    return Object.freeze({
      mode,
      status: holdStatusForMode(mode),
      humanReviewRequired: true,
      axis: verdict.axis === "none" ? "security-critical" : verdict.axis,
      confidence: Math.max(verdict.confidence, 1),
      scopeDeltaChanged: true,
      policySelfEdit: true,
      breakGlassApplied: false,
      reason: `policySelfEdit requires human review (${verdict.rationale})`,
    });
  }

  const breakGlassApplied = breakGlassEligible && verdict.breakGlassApproved;
  const meetsThreshold =
    verdict.humanReviewRequired && verdict.confidence >= threshold;

  if (meetsThreshold && !breakGlassApplied) {
    return Object.freeze({
      mode,
      status: holdStatusForMode(mode),
      humanReviewRequired: true,
      axis: verdict.axis,
      confidence: verdict.confidence,
      scopeDeltaChanged: verdict.scopeDeltaChanged,
      policySelfEdit: false,
      breakGlassApplied: false,
      reason: `semantic classifier flagged ${verdict.axis} (confidence=${verdict.confidence.toFixed(2)}): ${verdict.rationale}`,
    });
  }

  const reason = breakGlassApplied
    ? `trusted break-glass approved relaxation: ${verdict.rationale}`
    : `semantic classifier passed (axis=${verdict.axis}, confidence=${verdict.confidence.toFixed(2)})`;

  return Object.freeze({
    mode,
    status: "pass",
    humanReviewRequired: false,
    axis: verdict.axis,
    confidence: verdict.confidence,
    scopeDeltaChanged: verdict.scopeDeltaChanged,
    policySelfEdit: false,
    breakGlassApplied,
    reason,
  });
}

/**
 * Evaluate the semantic risk classifier gate under `off`, `advisory`, or `enforcing` mode.
 * Fail-closed on `policySelfEdit` or missing/invalid SHA-bound output in `enforcing` mode.
 */
export function evaluateSemanticClassifierGate(
  params: EvaluateSemanticClassifierGateParams,
): SemanticClassifierOutcome {
  const threshold = params.confidenceThreshold ?? 0.7;
  const policySelfEdit = Boolean(params.policySelfEdit);
  const breakGlassEligible = Boolean(params.breakGlassEligible);

  if (params.mode === "off") {
    return Object.freeze({
      mode: "off",
      status: "skip",
      humanReviewRequired: policySelfEdit,
      axis: policySelfEdit ? "security-critical" : "none",
      confidence: policySelfEdit ? 1 : 0,
      scopeDeltaChanged: policySelfEdit,
      policySelfEdit,
      breakGlassApplied: false,
      reason: "semantic classifier mode is off",
    });
  }

  const validation = validateSemanticClassifierOutput({
    raw: params.rawOutput,
    expectedHeadSha: params.expectedHeadSha,
  });

  if (!validation.ok) {
    return Object.freeze({
      mode: params.mode,
      status: holdStatusForMode(params.mode),
      humanReviewRequired: true,
      axis: policySelfEdit ? "security-critical" : "none",
      confidence: 0,
      scopeDeltaChanged: true,
      policySelfEdit,
      breakGlassApplied: false,
      reason: `semantic classifier fail-closed: ${validation.reason}`,
    });
  }

  return evaluateValidatedVerdict({
    mode: params.mode,
    verdict: validation.verdict,
    threshold,
    policySelfEdit,
    breakGlassEligible,
  });
}
