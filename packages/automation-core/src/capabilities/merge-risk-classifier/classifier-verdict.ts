import {
  isPlainObject,
  type LimitRefusal,
  type SemanticClassifierMode,
  type SemanticClassifierOutcome,
  type SemanticClassifierVerdictRecord,
  type SemanticRiskAxis,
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
  | { readonly ok: true; readonly verdict: SemanticClassifierVerdictRecord }
  | { readonly ok: false; readonly reason: string };

export interface EvaluateSemanticClassifierGateParams {
  readonly mode: SemanticClassifierMode;
  readonly expectedHeadSha: string;
  readonly rawOutput?: unknown;
  readonly confidenceThreshold?: number | undefined;
  readonly policySelfEdit?: boolean | undefined;
  readonly breakGlassEligible?: boolean | undefined;
  readonly refusal?: LimitRefusal | undefined;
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
  if (typeof raw.axis !== "string" || !VALID_AXES.has(raw.axis as SemanticRiskAxis)) {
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

export function validateSemanticClassifierOutput(
  params: ValidateSemanticClassifierOutputParams,
): SemanticClassifierValidationResult {
  const expectedSha = params.expectedHeadSha.trim().toLowerCase();
  if (!SHA40_RE.test(expectedSha)) {
    return failValidation("expectedHeadSha must be a 40-hex commit SHA");
  }
  if (!isPlainObject(params.raw)) {
    return failValidation("semantic classifier output is missing or not a JSON object");
  }
  const headSha =
    typeof params.raw.head_sha === "string" ? params.raw.head_sha.trim().toLowerCase() : "";
  if (headSha !== expectedSha) {
    return failValidation(
      `semantic classifier head_sha mismatch (expected ${expectedSha.slice(0, 12)}, got ${headSha.slice(0, 12) || "missing"})`,
    );
  }
  const fieldError = validateScalarFields(params.raw);
  if (fieldError) {
    return failValidation(fieldError);
  }
  const rationale = typeof params.raw.rationale === "string" ? params.raw.rationale.trim() : "";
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
        typeof params.raw.breakGlassApproved === "boolean" ? params.raw.breakGlassApproved : false,
      rationale,
      evidencePaths: parseEvidencePaths(params.raw.evidencePaths),
    }),
  });
}

/** A repository cannot switch the check off for a change of the review rules. */
export function resolveModeForChange(
  mode: SemanticClassifierMode,
  policySelfEdit: boolean,
): SemanticClassifierMode {
  return policySelfEdit ? "enforcing" : mode;
}

const usualThreshold = 0.7;

function resolveThreshold(configured = usualThreshold, policySelfEdit: boolean): number {
  const lowestAllowed = policySelfEdit ? usualThreshold : 0;
  return Math.max(configured, lowestAllowed);
}

function holdStatusForMode(mode: SemanticClassifierMode): "hold" | "advisory-hold" {
  return mode === "enforcing" ? "hold" : "advisory-hold";
}

function evaluateValidatedVerdict(params: {
  readonly mode: SemanticClassifierMode;
  readonly verdict: SemanticClassifierVerdictRecord;
  readonly threshold: number;
  readonly policySelfEdit: boolean;
  readonly breakGlassEligible: boolean;
}): SemanticClassifierOutcome {
  const { mode, verdict, threshold, policySelfEdit, breakGlassEligible } = params;
  const breakGlassApplied = !policySelfEdit && breakGlassEligible && verdict.breakGlassApproved;
  const isSure = verdict.confidence >= threshold;
  const isInDoubt =
    policySelfEdit && !verdict.humanReviewRequired && (!isSure || verdict.axis !== "none");
  const asksPerson = isInDoubt || (verdict.humanReviewRequired && (policySelfEdit || isSure));

  if (asksPerson && !breakGlassApplied) {
    return Object.freeze({
      mode,
      status: holdStatusForMode(mode),
      humanReviewRequired: true,
      axis: verdict.axis,
      confidence: verdict.confidence,
      scopeDeltaChanged: verdict.scopeDeltaChanged,
      policySelfEdit,
      breakGlassApplied: false,
      reason: `semantic classifier ${isInDoubt ? "is not sure about a changed review rule:" : "flagged"} ${verdict.axis} (confidence=${verdict.confidence.toFixed(2)}): ${verdict.rationale}`,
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
    policySelfEdit,
    breakGlassApplied,
    reason,
  });
}

export function evaluateSemanticClassifierGate(
  params: EvaluateSemanticClassifierGateParams,
): SemanticClassifierOutcome {
  const policySelfEdit = Boolean(params.policySelfEdit);
  const threshold = resolveThreshold(params.confidenceThreshold, policySelfEdit);
  const breakGlassEligible = Boolean(params.breakGlassEligible);
  const mode = resolveModeForChange(params.mode, policySelfEdit);

  if (mode === "off") {
    return Object.freeze({
      mode: "off",
      status: "skip",
      humanReviewRequired: false,
      axis: "none",
      confidence: 0,
      scopeDeltaChanged: false,
      policySelfEdit,
      breakGlassApplied: false,
      reason: "semantic classifier mode is off",
    });
  }

  // Why: nobody has compared a changed review rule yet, so a person decides that change also after a limit.
  if (params.refusal && !params.rawOutput && mode === "enforcing" && !policySelfEdit) {
    return Object.freeze({
      mode,
      status: "waiting",
      refusal: params.refusal,
      humanReviewRequired: false,
      axis: "none",
      confidence: 0,
      scopeDeltaChanged: false,
      policySelfEdit,
      breakGlassApplied: false,
      reason: "semantic classifier waits: a usage or credit limit stopped it",
    });
  }

  const validation = validateSemanticClassifierOutput({
    raw: params.rawOutput,
    expectedHeadSha: params.expectedHeadSha,
  });

  if (!validation.ok) {
    return Object.freeze({
      mode,
      status: holdStatusForMode(mode),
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
    mode,
    verdict: validation.verdict,
    threshold,
    policySelfEdit,
    breakGlassEligible,
  });
}
