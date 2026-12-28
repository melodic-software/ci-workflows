import { CODEX_FALLBACK_PROVENANCE, codexReviewFoundNothing } from "./codex-fallback.ts";
import { isDependabotCarryForwardDisallowed } from "./incremental-review.ts";
import { isReleasedByOwner } from "./merge-risk-hold.ts";
import type { ReducePrPipelineVerdictsParams, ReviewFindingRecord } from "./verdict-types.ts";

export function failedContextStageState(ctxResult: string, failureReasons: string[]) {
  failureReasons.push(`resolve-pr-context ended with '${ctxResult}'`);
  return {
    codeVerdict: "skip",
    codeProvenance: "",
    securityVerdict: "skip",
    securityProvenance: "",
    specStatus: "hold",
    specProvenance: "",
    verifyHold: true,
    specBlocking: true,
  };
}

export function shouldRouteSemanticClassifier(
  resolvedPolicyDecision: ReducePrPipelineVerdictsParams["policyDecision"],
  semanticClassifierOutcome: ReducePrPipelineVerdictsParams["semanticClassifierOutcome"],
): boolean {
  return resolvedPolicyDecision === undefined || semanticClassifierOutcome?.status !== "hold";
}

export function countLaneFindings(
  lane: "code-review" | "security-review",
  provenance: string,
  findings: readonly ReviewFindingRecord[],
  codexFallback: ReducePrPipelineVerdictsParams["codexFallback"],
): number | null {
  return provenance === CODEX_FALLBACK_PROVENANCE && !codexReviewFoundNothing(lane, codexFallback)
    ? null
    : findings.length;
}

function canReleaseEscalation(params: ReducePrPipelineVerdictsParams): boolean {
  return (
    isReleasedByOwner(params) && !isDependabotCarryForwardDisallowed(params.dependabotTier ?? "")
  );
}

export function selectHeldReview(params: ReducePrPipelineVerdictsParams) {
  const state = params.heldReview;
  if (!state?.held || state.head_sha !== params.headSha || !canReleaseEscalation(params)) return;
  if (params.runCodeReview || params.runSecurityReview || params.runSpecVerify) return;
  return state;
}

export function releasedStageState(
  state: NonNullable<ReducePrPipelineVerdictsParams["heldReview"]>,
  codeFindings: ReviewFindingRecord[],
  securityFindings: ReviewFindingRecord[],
) {
  const { code_review: code, security_review: security, held } = state;
  if (!held) throw new Error("Missing held review");
  codeFindings.push(...code.partitions.flatMap((part) => part.findings));
  securityFindings.push(...security.partitions.flatMap((part) => part.findings));
  return {
    codeVerdict: code.verdict,
    codeProvenance: code.provenance,
    securityVerdict: security.verdict,
    securityProvenance: security.provenance,
    specStatus: held.specStatus,
    specProvenance: held.specProvenance,
    verifyHold: false,
    specBlocking: held.specBlocking ?? true,
  };
}

export function resolveSecuritySkipReason(
  snapshot: ReturnType<typeof selectHeldReview>,
  runSecurityReview: boolean,
  securitySkipReason: string,
): string {
  return snapshot?.security_review.skip_reason ?? (runSecurityReview ? "" : securitySkipReason);
}

export function recordLostHeldReview(lostReview: boolean, holdReasons: string[]): void {
  if (!lostReview) return;
  holdReasons.push(
    "The review or its release changed after planning. Remove the needs-human label to start a new review of this commit.",
  );
}

export function computePipelineOutcome(
  ctxResult: string,
  stages: {
    readonly codeVerdict: string;
    readonly securityVerdict: string;
    readonly specStatus: string;
    readonly specBlocking: boolean;
  },
  verifyHold: boolean,
): "fail" | "hold" | "pass" {
  const { codeVerdict, securityVerdict, specStatus, specBlocking } = stages;
  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    (specStatus === "fail" && specBlocking);
  const hasHold = verifyHold || securityVerdict === "hold";
  return hasFail ? "fail" : hasHold ? "hold" : "pass";
}
