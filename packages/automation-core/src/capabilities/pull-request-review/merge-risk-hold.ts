import type {
  MergeRiskPolicyDecisionSummary,
  OwnerReleaseVerification,
  SemanticClassifierOutcome,
} from "#shared/kernel/index.ts";

import { isHardBillingInfraPath, isRoutineDocOrTestPath } from "./merge-risk-patterns.ts";

export const DEFAULT_SEMANTIC_CLEAR_CONFIDENCE_THRESHOLD = 0.7;

export const DEFAULT_SEMANTICALLY_CLEARABLE_SIGNALS: readonly string[] = Object.freeze(["billing"]);

const HOLD_PATH_FLOOR_REASON_PATTERN = /\bHOLD_PATH_FLOOR\b/u;
const ESCALATE_ON_REASON_PATTERN = /^matched escalateOn rule '([^']+)'$/u;
const SHA40_RE = /^[0-9a-f]{40}$/u;

export interface MergeRiskHoldParams {
  readonly headSha?: string | undefined;
  readonly dependabotTier: string;
  readonly dependabotCommitsVerified: boolean;
  readonly isDependabotAutoSkip: boolean;
  readonly ctxResult: string;
  readonly codeVerdict: string;
  readonly securityVerdict: string;
  readonly codeFindingsCount: number | null;
  readonly securityFindingsCount: number | null;
  readonly mergeRiskEscalated: boolean;
  readonly mergeRiskEscalationReasons: readonly string[];
  readonly holdReasons: string[];
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
  readonly advisoryReasons?: string[] | undefined;
  readonly clearableSignals?: readonly string[] | undefined;
  readonly semanticClearConfidenceThreshold?: number | undefined;
  readonly changedPaths?: readonly string[] | undefined;
  readonly ownerRelease?: OwnerReleaseVerification | undefined;
  readonly policyDecision?: MergeRiskPolicyDecisionSummary | undefined;
}

function isCleanVerifiedDependabotPass(params: MergeRiskHoldParams): boolean {
  if (params.dependabotTier === "" || params.dependabotTier === "not-dependabot") return false;
  if (params.isDependabotAutoSkip) return true;
  if (!params.dependabotCommitsVerified) return false;
  return (
    params.ctxResult === "success" &&
    params.codeVerdict === "pass" &&
    params.securityVerdict === "pass" &&
    params.codeFindingsCount === 0 &&
    params.securityFindingsCount === 0
  );
}

function extractOnlyClearableSignals(
  reasons: readonly string[],
  clearableSignals: ReadonlySet<string>,
): readonly string[] | null {
  if (reasons.length === 0) return null;
  const matchedSignals: string[] = [];
  for (const reason of reasons) {
    if (HOLD_PATH_FLOOR_REASON_PATTERN.test(reason)) return null;
    const match = ESCALATE_ON_REASON_PATTERN.exec(reason.trim());
    if (!match?.[1] || !clearableSignals.has(match[1])) return null;
    matchedSignals.push(match[1]);
  }
  return Object.freeze(matchedSignals);
}

function isSemanticClassifierCleanAllow(
  outcome: SemanticClassifierOutcome | undefined,
  minConfidence: number,
  requireEnforcingMode: boolean,
): boolean {
  if (!outcome || outcome.mode === "off") return false;
  if (requireEnforcingMode && outcome.mode !== "enforcing") return false;
  return (
    outcome.status === "pass" &&
    !outcome.humanReviewRequired &&
    outcome.axis === "none" &&
    !outcome.policySelfEdit &&
    !outcome.breakGlassApplied &&
    typeof outcome.confidence === "number" &&
    Number.isFinite(outcome.confidence) &&
    outcome.confidence >= minConfidence
  );
}

function resolveEffectiveSemanticClearThreshold(configured: number | undefined): number {
  if (typeof configured === "number" && Number.isFinite(configured)) {
    return Math.max(DEFAULT_SEMANTIC_CLEAR_CONFIDENCE_THRESHOLD, configured);
  }
  return DEFAULT_SEMANTIC_CLEAR_CONFIDENCE_THRESHOLD;
}

function trySemanticClassifierClear(params: MergeRiskHoldParams): boolean {
  if (params.ctxResult !== "success") return false;
  const minConfidence = resolveEffectiveSemanticClearThreshold(
    params.semanticClearConfidenceThreshold,
  );
  const clearable = new Set(params.clearableSignals ?? DEFAULT_SEMANTICALLY_CLEARABLE_SIGNALS);
  const clearedSignals = extractOnlyClearableSignals(params.mergeRiskEscalationReasons, clearable);
  if (!clearedSignals) return false;

  const changedPaths = params.changedPaths;
  if (
    clearedSignals.includes("billing") &&
    (!changedPaths ||
      changedPaths.length === 0 ||
      changedPaths.some(
        (filePath) => !isRoutineDocOrTestPath(filePath) && isHardBillingInfraPath(filePath),
      ))
  ) {
    return false;
  }

  const outcome = params.semanticClassifierOutcome;
  if (!outcome) return false;
  if (isSemanticClassifierCleanAllow(outcome, minConfidence, true)) {
    params.advisoryReasons?.push(
      `merge-risk deterministic escalateOn (${clearedSignals.join(", ")}) cleared by enforcing semantic classifier (axis=${outcome.axis}, confidence=${outcome.confidence.toFixed(2)}): ${outcome.reason}`,
    );
    return true;
  }

  if (
    outcome.mode === "advisory" &&
    isSemanticClassifierCleanAllow(outcome, minConfidence, false)
  ) {
    params.advisoryReasons?.push(
      `advisory semantic classifier saw no cost/infra diff for (${clearedSignals.join(", ")}) (confidence=${outcome.confidence.toFixed(2)}), but hold stays active until semanticClassifier.mode is enforcing`,
    );
  }
  return false;
}

export function isReleasedByOwner(
  params: Pick<MergeRiskHoldParams, "headSha" | "ownerRelease">,
): params is typeof params & { readonly ownerRelease: OwnerReleaseVerification } {
  if (!params.ownerRelease?.valid) return false;
  const expectedSha = (params.headSha ?? "").trim().toLowerCase();
  const matchedSha = (params.ownerRelease.matchedSha ?? "").trim().toLowerCase();
  return SHA40_RE.test(expectedSha) && matchedSha === expectedSha;
}

/** A release answers a review only when the held commit already showed that review's question. */
export function asksForOwner(
  params: Pick<MergeRiskHoldParams, "headSha" | "ownerRelease">,
  review: "code" | "security",
  verdict: string,
): boolean {
  if (verdict !== "escalate") return false;
  return !(
    isReleasedByOwner(params) && Boolean(params.ownerRelease.answeredReviews?.includes(review))
  );
}

function tryOwnerReleaseClear(params: MergeRiskHoldParams): boolean {
  if (!isReleasedByOwner(params)) return false;
  params.advisoryReasons?.push(params.ownerRelease.reason);
  return true;
}

function evaluatePolicyDecisionHold(
  policyDecision: MergeRiskPolicyDecisionSummary,
  holdReasons: string[],
  advisoryReasons?: string[],
): boolean {
  if (!policyDecision.holdRequired) {
    if (policyDecision.advisoryNotes.length > 0) {
      advisoryReasons?.push(...policyDecision.advisoryNotes);
    }
    if (policyDecision.digestRequired) {
      const detail =
        policyDecision.reasons.length > 0
          ? policyDecision.reasons.join("; ")
          : "routed to async risk digest";
      advisoryReasons?.push(`risk-digest (${policyDecision.tier}): ${detail}`);
    }
    return false;
  }
  const detail =
    policyDecision.reasons.length > 0
      ? policyDecision.reasons.join("; ")
      : "critical risk policy requires human review";
  holdReasons.push(`merge-risk policy (${policyDecision.tier}): ${detail}`);
  return true;
}

export function evaluateMergeRiskHold(params: MergeRiskHoldParams): boolean {
  if (params.policyDecision !== undefined) {
    return evaluatePolicyDecisionHold(
      params.policyDecision,
      params.holdReasons,
      params.advisoryReasons,
    );
  }
  if (!params.mergeRiskEscalated || isCleanVerifiedDependabotPass(params)) return false;
  if (tryOwnerReleaseClear(params)) return false;
  if (trySemanticClassifierClear(params)) return false;
  params.holdReasons.push(
    params.mergeRiskEscalationReasons.length > 0
      ? `merge-risk escalated: ${params.mergeRiskEscalationReasons.join("; ")}`
      : "merge-risk escalated: pull request matched hold floor or escalateOn policy; human review required",
  );
  return true;
}
