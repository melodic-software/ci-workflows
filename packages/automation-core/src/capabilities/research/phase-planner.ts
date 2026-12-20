import type { WorkItemId } from "#shared/kernel/index.ts";
import { trimChar } from "#shared/runtime/index.ts";

export type InvestigationPhaseId =
  | "problem-framing"
  | "architecture-options"
  | "prototype-spike"
  | "verification-plan";

export interface InvestigationPhaseSpec {
  readonly id: InvestigationPhaseId;
  readonly goal: string;
  readonly required: boolean;
}

export interface InvestigationPhasePlan {
  readonly workItemId: WorkItemId;
  readonly ownerCapability: "research";
  readonly branchName: string;
  readonly phases: readonly InvestigationPhaseSpec[];
  readonly excludedExplorationWork: boolean;
  readonly needsPrototypeActionable: boolean;
}

export interface InvestigationCompensationInput {
  readonly workItemId: WorkItemId;
  readonly branchName: string;
  readonly completedPhases: readonly InvestigationPhaseId[];
  readonly failureReason: string;
  readonly branchCreated: boolean;
  readonly humanEscalationNeeded?: boolean;
}

export interface InvestigationCompensationStep {
  readonly action:
    | "delete-investigation-branch"
    | "post-compensation-comment"
    | "apply-human-hold-label"
    | "emit-lifecycle-event";
  readonly target: string;
  readonly reason: string;
}

export interface InvestigationCompensationPlan {
  readonly workItemId: WorkItemId;
  readonly safeToRetry: boolean;
  readonly steps: readonly InvestigationCompensationStep[];
}

const DEFAULT_BRANCH_PREFIX = "investigation/item-";

/** Format normalized investigation branch name for a `WorkItemId`. */
export function buildInvestigationBranchName(
  workItemId: WorkItemId,
  branchPrefix = DEFAULT_BRANCH_PREFIX,
): string {
  const safeId = trimChar(
    workItemId.toLowerCase().replaceAll(/[^a-z0-9_-]+/g, "-"),
    "-",
  );
  return `${branchPrefix}${safeId.length > 0 ? safeId : "unknown"}`;
}

/**
 * Plan ordered single-owner `#1456` `research` phases while excluding duplicated
 * exploration search and preventing silent `needs-prototype` no-ops.
 */
export function planInvestigationPhases(input: {
  readonly workItemId: WorkItemId;
  readonly explorationCompleted: boolean;
  readonly needsPrototype?: boolean;
  readonly branchPrefix?: string;
}): InvestigationPhasePlan {
  const needsPrototype = Boolean(input.needsPrototype);
  const phases: InvestigationPhaseSpec[] = [
    {
      id: "problem-framing",
      goal: "Synthesize explored codebase constraints and design boundaries",
      required: true,
    },
    {
      id: "architecture-options",
      goal: "Compare concrete implementation alternatives and select lowest-risk option",
      required: true,
    },
    ...(needsPrototype
      ? [
          {
            id: "prototype-spike" as const,
            goal: "Create executable prototype spike on dedicated investigation branch instead of silent no-op",
            required: true,
          },
        ]
      : []),
    {
      id: "verification-plan",
      goal: "Define testable acceptance proofs and rollback boundaries",
      required: true,
    },
  ];

  return {
    workItemId: input.workItemId,
    ownerCapability: "research",
    branchName: buildInvestigationBranchName(
      input.workItemId,
      input.branchPrefix,
    ),
    phases,
    excludedExplorationWork: input.explorationCompleted,
    needsPrototypeActionable: needsPrototype,
  };
}

/**
 * Plan deterministic compensation actions when an investigation run fails mid-flight
 * so orphaned `investigation/item-*` branches and silent holds are cleaned up.
 */
export function planInvestigationCompensation(
  input: InvestigationCompensationInput,
): InvestigationCompensationPlan {
  const steps: InvestigationCompensationStep[] = [];
  if (input.branchCreated) {
    steps.push({
      action: "delete-investigation-branch",
      target: input.branchName,
      reason: `Clean up incomplete investigation branch after failure: ${input.failureReason}`,
    });
  }
  steps.push({
    action: "post-compensation-comment",
    target: input.workItemId,
    reason: `Record incomplete phases (${input.completedPhases.join(", ") || "none"}) and failure cause`,
  });
  if (input.humanEscalationNeeded) {
    steps.push({
      action: "apply-human-hold-label",
      target: "needs-human",
      reason: input.failureReason,
    });
  }
  steps.push({
    action: "emit-lifecycle-event",
    target: "research",
    reason: "Emit terminal failed/compensated lifecycle record",
  });

  return {
    workItemId: input.workItemId,
    safeToRetry: !input.humanEscalationNeeded,
    steps,
  };
}
