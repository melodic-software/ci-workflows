import type { WorkItemId } from "#shared/kernel/index.ts";

export interface MergedPullRequestRef {
  readonly number: number;
  readonly mergeCommitSha: string;
}

export interface DeterministicExistingFixPrecheckResult {
  readonly status: "candidate-existing-fix" | "no-match";
  readonly mergedPullRequests: readonly MergedPullRequestRef[];
  readonly requiresVerificationRun: boolean;
  readonly summary: string;
}

export interface ExistingFixPivotInput {
  readonly workItemId: WorkItemId;
  readonly existingFixVerified: boolean;
  readonly proofCommand?: string;
  readonly proofExitCode?: number;
  readonly evidenceSummary?: string;
  readonly disclosedLimits?: readonly string[];
}

export interface ExistingFixPivotDecision {
  readonly workItemId: WorkItemId;
  readonly ownerCapability: "exploration";
  readonly pivotToClose: boolean;
  readonly nextCapability: "work-triage" | "research" | "work-implementation";
  readonly requiresResearch: boolean;
  readonly disclosedLimits: readonly string[];
  readonly reason: string;
}

export interface ExplorationScopePlan {
  readonly workItemId: WorkItemId;
  readonly ownerCapability: "exploration";
  readonly verifyExistingFix: boolean;
  readonly targetPaths: readonly string[];
  readonly excludedResponsibilities: readonly string[];
}

export function evaluateDeterministicExistingFixPrecheck(
  mergedPullRequests: readonly MergedPullRequestRef[],
): DeterministicExistingFixPrecheckResult {
  if (mergedPullRequests.length === 0) {
    return {
      status: "no-match",
      mergedPullRequests,
      requiresVerificationRun: false,
      summary: "No merged pull request is linked to the work item",
    };
  }
  return {
    status: "candidate-existing-fix",
    mergedPullRequests,
    requiresVerificationRun: true,
    summary: `Found ${mergedPullRequests.length} merged pull request(s) linked to the work item`,
  };
}

export function evaluateExistingFixPivot(
  input: ExistingFixPivotInput,
  requiresResearch = true,
): ExistingFixPivotDecision {
  const hasVerifiedCommand =
    input.existingFixVerified &&
    input.proofCommand !== undefined &&
    input.proofCommand.trim().length > 0 &&
    input.proofExitCode === 0;

  if (hasVerifiedCommand) {
    return {
      workItemId: input.workItemId,
      ownerCapability: "exploration",
      pivotToClose: true,
      nextCapability: "work-triage",
      requiresResearch: false,
      disclosedLimits: input.disclosedLimits ?? [],
      reason: input.evidenceSummary ?? `Existing fix verified via "${input.proofCommand}"`,
    };
  }

  return {
    workItemId: input.workItemId,
    ownerCapability: "exploration",
    pivotToClose: false,
    nextCapability: requiresResearch ? "research" : "work-implementation",
    requiresResearch,
    disclosedLimits: input.disclosedLimits ?? [],
    reason: input.existingFixVerified
      ? "Existing fix flagged without passing proof command evidence; continuing investigation"
      : "Issue still reproduces; continuing to next single-owner capability",
  };
}

export function planExplorationScope(input: {
  readonly workItemId: WorkItemId;
  readonly targetPaths: readonly string[];
  readonly verifyExistingFix?: boolean;
}): ExplorationScopePlan {
  return {
    workItemId: input.workItemId,
    ownerCapability: "exploration",
    verifyExistingFix: input.verifyExistingFix ?? true,
    targetPaths: input.targetPaths,
    excludedResponsibilities: [
      "architecture-tradeoff-authoring",
      "branch-code-edits",
      "external-rfc-synthesis",
    ],
  };
}
