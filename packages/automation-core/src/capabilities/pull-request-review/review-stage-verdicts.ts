import { CODEX_FALLBACK_PROVENANCE, codexReviewFoundNothing } from "./codex-fallback.ts";
import { isDependabotCarryForwardDisallowed } from "./incremental-review.ts";
import type { ReviewStatePayload } from "./incremental-review-types.ts";
import { isReleasedByOwner } from "./owner-release-match.ts";
import type { ReviewWait } from "./review-wait.ts";
import type {
  PipelineOutcome,
  ReducePrPipelineVerdictsParams,
  ReviewFindingRecord,
} from "./verdict-types.ts";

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

export function refuseHeldReview(params: ReducePrPipelineVerdictsParams): string {
  const { heldReview } = params;
  if (!heldReview) return "";
  if (heldReview.refusal !== undefined) return heldReview.refusal;
  const { held, head_sha } = heldReview.state;
  if (!held || head_sha !== params.headSha) return "it does not hold this commit";
  if (!canReleaseEscalation(params)) return "no accepted release of this commit was found";
  return params.runCodeReview || params.runSecurityReview || params.runSpecVerify
    ? "this run reviews the commit again"
    : "";
}

export function selectHeldReview(params: ReducePrPipelineVerdictsParams) {
  return refuseHeldReview(params) ? undefined : params.heldReview?.state;
}

export function releasedStageState(
  state: ReviewStatePayload,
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

export function recordEscalation(escalatedLanes: readonly string[], holdReasons: string[]): void {
  if (escalatedLanes.length === 0) return;
  holdReasons.push(`${escalatedLanes.join(" and ")} asked for a person to decide`);
}

export function recordLostHeldReview(
  refusal: string,
  holdReasons: string[],
  asksForApproval = false,
): void {
  if (!refusal) return;
  const newReview = asksForApproval
    ? ""
    : " Remove the needs-human label to start a new review of this commit.";
  holdReasons.push(`The held review could not be released: ${refusal}.${newReview}`);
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
  waiting: ReviewWait | undefined,
): PipelineOutcome {
  const { codeVerdict, securityVerdict, specStatus, specBlocking } = stages;
  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    (specStatus === "fail" && specBlocking);
  const hasHold = verifyHold || securityVerdict === "hold";
  if (hasFail) return "fail";
  if (hasHold) return "hold";
  return waiting ? "waiting" : "pass";
}
