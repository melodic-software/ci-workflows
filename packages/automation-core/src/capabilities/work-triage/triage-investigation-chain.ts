import type { WorkItemId } from "#shared/kernel/index.ts";

export type TriageNextAction =
  "explore" | "research" | "implement" | "close-already-fixed" | "hold-human";

export interface TriageInvestigationChainInput {
  readonly workItemId: WorkItemId;
  readonly admitted: boolean;
  readonly explorationCompleted: boolean;
  readonly researchCompleted: boolean;
  readonly existingFixVerified: boolean;
  readonly requiresResearch: boolean;
}

export interface TriageInvestigationChainDecision {
  readonly workItemId: WorkItemId;
  readonly nextAction: TriageNextAction;
  readonly ownerCapability: "work-triage" | "exploration" | "research" | "work-implementation";
  readonly reason: string;
}

export function evaluateTriageInvestigationChain(
  input: TriageInvestigationChainInput,
): TriageInvestigationChainDecision {
  if (!input.admitted) {
    return {
      workItemId: input.workItemId,
      nextAction: "hold-human",
      ownerCapability: "work-triage",
      reason: "Work item did not pass triage admission gates",
    };
  }
  if (input.existingFixVerified) {
    return {
      workItemId: input.workItemId,
      nextAction: "close-already-fixed",
      ownerCapability: "exploration",
      reason: "Existing fix verified on default branch; no implementation needed",
    };
  }
  if (!input.explorationCompleted) {
    return {
      workItemId: input.workItemId,
      nextAction: "explore",
      ownerCapability: "exploration",
      reason: "Exploration owns codebase inspection and verify-existing-fix before research",
    };
  }
  if (input.requiresResearch && !input.researchCompleted) {
    return {
      workItemId: input.workItemId,
      nextAction: "research",
      ownerCapability: "research",
      reason: "Research owns design plan generation after exploration completes",
    };
  }
  return {
    workItemId: input.workItemId,
    nextAction: "implement",
    ownerCapability: "work-implementation",
    reason: "Required investigation phases satisfied; ready for implementation slot",
  };
}
