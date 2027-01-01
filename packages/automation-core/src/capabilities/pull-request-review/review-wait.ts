import { earliestReset, type LimitRefusal } from "#shared/kernel/index.ts";

export const WAITING_VERDICT = "waiting";
export const MERGE_RISK_STAGE = "merge-risk-classifier";

export interface RefusedStage {
  readonly stage: string;
  readonly refusal: LimitRefusal;
}

export interface ReviewWait extends LimitRefusal {
  readonly stages: readonly string[];
  /** A security-sensitive change whose security review or merge risk check has not finished. */
  readonly needsApproval: boolean;
}

export function recordRefusal(
  refusedStages: RefusedStage[],
  stage: string,
  resolved: { readonly verdict: string; readonly refusal?: LimitRefusal | undefined },
): void {
  const { verdict, refusal } = resolved;
  if (refusal && (verdict === WAITING_VERDICT || verdict === "escalate")) {
    refusedStages.push({ stage, refusal });
  }
}

export function summarizeWait(
  refusedStages: readonly RefusedStage[],
  securityVerdict: string,
  isSecuritySensitive = true,
): ReviewWait | undefined {
  if (refusedStages.length === 0) return undefined;
  const stages = refusedStages.map(({ stage }) => stage);
  return {
    resetsAt: earliestReset(refusedStages.map(({ refusal }) => refusal)),
    failureClasses: [
      ...new Set(refusedStages.flatMap(({ refusal }) => refusal.failureClasses)),
    ].sort((a, b) => a.localeCompare(b)),
    stages,
    needsApproval:
      isSecuritySensitive &&
      (securityVerdict === WAITING_VERDICT || stages.includes(MERGE_RISK_STAGE)),
  };
}
