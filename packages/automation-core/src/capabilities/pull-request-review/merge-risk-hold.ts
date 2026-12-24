export interface MergeRiskHoldParams {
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

export function evaluateMergeRiskHold(params: MergeRiskHoldParams): boolean {
  if (!params.mergeRiskEscalated || isCleanVerifiedDependabotPass(params)) return false;
  params.holdReasons.push(
    params.mergeRiskEscalationReasons.length > 0
      ? `merge-risk escalated: ${params.mergeRiskEscalationReasons.join("; ")}`
      : "merge-risk escalated: pull request matched hold floor or escalateOn policy; human review required",
  );
  return true;
}
