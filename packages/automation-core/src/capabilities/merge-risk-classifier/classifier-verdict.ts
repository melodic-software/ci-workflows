import { DEFAULT_REVIEW_POLICY } from "#shared/configuration/index.ts";
import {
  GITHUB_THREAD_ADDRESS,
  isPlainObject,
  type LimitRefusal,
  type SemanticClassifierMode,
  type SemanticClassifierOutcome,
  type SemanticClassifierVerdictRecord,
  type SemanticRiskAxis,
  type VisibleChange,
} from "#shared/kernel/index.ts";

const SHA40_RE = /^[0-9a-f]{40}$/u;
const WHOLE_ADDRESS_RE = new RegExp(`^${GITHUB_THREAD_ADDRESS}$`, "u");
const VALID_AXES = new Set<SemanticRiskAxis>([
  "intent-change",
  "design-change",
  "security-critical",
  "cost-risk",
  "none",
]);

interface ReviewedPullRequest {
  readonly repository: string;
  readonly prNumber: number;
}

export interface ValidateSemanticClassifierOutputParams extends ReviewedPullRequest {
  readonly raw: unknown;
  readonly expectedHeadSha: string;
}

export type SemanticClassifierValidationResult =
  | { readonly ok: true; readonly verdict: SemanticClassifierVerdictRecord }
  | { readonly ok: false; readonly reason: string };

export interface EvaluateSemanticClassifierGateParams extends ReviewedPullRequest {
  readonly mode: SemanticClassifierMode;
  readonly expectedHeadSha: string;
  readonly rawOutput?: unknown;
  readonly confidenceThreshold?: number | undefined;
  readonly policySelfEdit?: boolean | undefined;
  readonly refusal?: LimitRefusal | undefined;
}

function failValidation(reason: string): SemanticClassifierValidationResult {
  return Object.freeze({ ok: false, reason });
}

function parseTextList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function findApprovalError(
  approvedIn: string,
  { repository, prNumber }: ReviewedPullRequest,
): string | null {
  if (!WHOLE_ADDRESS_RE.test(approvedIn)) {
    return "visibleChange.approvedIn must be the GitHub address where the owner approved this look";
  }
  const [ownOwner, ownName] = repository.trim().toLowerCase().split("/");
  if (!ownOwner || !ownName || !(prNumber > 0)) {
    return "visibleChange.approvedIn cannot be checked without the repository and the number of this pull request";
  }
  const [owner, name, , number] = new URL(approvedIn).pathname.toLowerCase().slice(1).split("/");
  if (owner !== ownOwner) {
    return "visibleChange.approvedIn is in a repository of another owner than this pull request";
  }
  return name === ownName && Number(number) === prNumber
    ? "visibleChange.approvedIn is the address of this pull request, which cannot approve its own look"
    : null;
}

function parseVisibleChange(
  raw: unknown,
  pullRequest: ReviewedPullRequest,
): VisibleChange | string {
  if (!isPlainObject(raw)) return "visibleChange must be an object";
  const { status } = raw;
  if (status === "none") return Object.freeze({ status });
  if (status === "approved") {
    const approvedIn = typeof raw.approvedIn === "string" ? raw.approvedIn.trim() : "";
    return findApprovalError(approvedIn, pullRequest) ?? Object.freeze({ status, approvedIn });
  }
  if (status === "new" || status === "unsure") {
    return Array.isArray(raw.missingPictures)
      ? Object.freeze({ status, missingPictures: parseTextList(raw.missingPictures) })
      : "visibleChange.missingPictures must be an array";
  }
  return `invalid visibleChange status "${String(status ?? "")}"`;
}

export function needsOwnerView(
  change: VisibleChange,
): change is Extract<VisibleChange, { readonly status: "new" | "unsure" }> {
  return change.status === "new" || change.status === "unsure";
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
  const visibleChange = parseVisibleChange(params.raw.visibleChange, params);
  if (typeof visibleChange === "string") {
    return failValidation(visibleChange);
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
      visibleChange,
      rationale,
      evidencePaths: parseTextList(params.raw.evidencePaths),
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

const RULE_CHANGE_CONFIDENCE_FLOOR = 0.7;

function resolveThreshold(
  configured = DEFAULT_REVIEW_POLICY.riskConfidence,
  policySelfEdit: boolean,
): number {
  return policySelfEdit ? Math.max(configured, RULE_CHANGE_CONFIDENCE_FLOOR) : configured;
}

function holdStatusForMode(mode: SemanticClassifierMode): "hold" | "advisory-hold" {
  return mode === "enforcing" ? "hold" : "advisory-hold";
}

function describeVisibleHold({
  visibleChange,
  rationale,
}: SemanticClassifierVerdictRecord): string {
  if (!needsOwnerView(visibleChange)) return "";
  const { status, missingPictures } = visibleChange;
  const what =
    status === "new"
      ? "visible change that the owner has not approved"
      : "possibly visible change, the check is not sure";
  const pictures =
    missingPictures.length > 0
      ? `Missing pictures: ${missingPictures.join("; ")}`
      : "No picture is missing";
  return `${what}: ${rationale} ${pictures}`;
}

function evaluateValidatedVerdict(params: {
  readonly mode: SemanticClassifierMode;
  readonly verdict: SemanticClassifierVerdictRecord;
  readonly threshold: number;
  readonly policySelfEdit: boolean;
}): SemanticClassifierOutcome {
  const { mode, verdict, threshold, policySelfEdit } = params;
  const isSure = verdict.confidence >= threshold;
  const isInDoubt =
    policySelfEdit && !verdict.humanReviewRequired && (!isSure || verdict.axis !== "none");
  const asksPerson = isInDoubt || (verdict.humanReviewRequired && (policySelfEdit || isSure));
  const holdReasons = [
    asksPerson
      ? `semantic classifier ${isInDoubt ? "is not sure about a changed review rule:" : "flagged"} ${verdict.axis} (confidence=${verdict.confidence.toFixed(2)}): ${verdict.rationale}`
      : "",
    describeVisibleHold(verdict),
  ].filter(Boolean);
  const approvedLook = verdict.visibleChange.status === "approved" && {
    approvedLook: verdict.visibleChange.approvedIn,
  };

  if (holdReasons.length > 0) {
    return Object.freeze({
      mode,
      status: holdStatusForMode(mode),
      humanReviewRequired: true,
      axis: verdict.axis,
      confidence: verdict.confidence,
      scopeDeltaChanged: verdict.scopeDeltaChanged,
      policySelfEdit,
      ...approvedLook,
      reason: holdReasons.join(" | "),
    });
  }

  return Object.freeze({
    mode,
    status: "pass",
    humanReviewRequired: false,
    axis: verdict.axis,
    confidence: verdict.confidence,
    scopeDeltaChanged: verdict.scopeDeltaChanged,
    policySelfEdit,
    ...approvedLook,
    reason: `semantic classifier passed (axis=${verdict.axis}, confidence=${verdict.confidence.toFixed(2)})`,
  });
}

export function evaluateSemanticClassifierGate(
  params: EvaluateSemanticClassifierGateParams,
): SemanticClassifierOutcome {
  const policySelfEdit = Boolean(params.policySelfEdit);
  const threshold = resolveThreshold(params.confidenceThreshold, policySelfEdit);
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
      reason: "semantic classifier mode is off",
    });
  }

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
      reason: "semantic classifier waits: its AI provider is down",
    });
  }

  const validation = validateSemanticClassifierOutput({
    repository: params.repository,
    prNumber: params.prNumber,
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
      reason: `semantic classifier fail-closed: ${validation.reason}`,
    });
  }

  return evaluateValidatedVerdict({ mode, verdict: validation.verdict, threshold, policySelfEdit });
}
