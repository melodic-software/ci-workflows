import { earliestReset, type LimitRefusal } from "#shared/kernel/index.ts";

export const WAITING_VERDICT = "waiting";

export interface RefusedStage {
  readonly stage: string;
  readonly refusal: LimitRefusal;
}

export interface ReviewWait extends LimitRefusal {
  readonly stages: readonly string[];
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

export function summarizeWait(refusedStages: readonly RefusedStage[]): ReviewWait | undefined {
  if (refusedStages.length === 0) return undefined;
  return {
    resetsAt: earliestReset(refusedStages.map(({ refusal }) => refusal)),
    stages: refusedStages.map(({ stage }) => stage),
  };
}
