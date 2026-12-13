import type { WorkItemId } from "#shared/kernel/index.ts";

export interface MergedCommitRef {
  readonly sha: string;
  readonly message: string;
  readonly changedPaths: readonly string[];
}

export interface DeterministicExistingFixPrecheckInput {
  readonly workItemId: WorkItemId;
  readonly candidatePaths: readonly string[];
  readonly recentDefaultBranchCommits: readonly MergedCommitRef[];
}

export interface DeterministicExistingFixPrecheckResult {
  readonly status: "candidate-existing-fix" | "no-match";
  readonly matchingCommits: readonly MergedCommitRef[];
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

function commitMentionsItem(message: string, workItemId: string): boolean {
  const escaped = workItemId.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:#|\\b)${escaped}\\b`, "i").test(message);
}

/**
 * Deterministically inspect merged commits on the default branch for prior fixes
 * before allocating LLM exploration tokens (`#1456` `verify-existing-fix`).
 */
export function evaluateDeterministicExistingFixPrecheck(
  input: DeterministicExistingFixPrecheckInput,
): DeterministicExistingFixPrecheckResult {
  const matchingCommits = input.recentDefaultBranchCommits.filter((commit) => {
    if (commitMentionsItem(commit.message, input.workItemId)) {
      return true;
    }
    if (input.candidatePaths.length === 0) {
      return false;
    }
    return commit.changedPaths.some((path) =>
      input.candidatePaths.includes(path),
    );
  });

  if (matchingCommits.length === 0) {
    return {
      status: "no-match",
      matchingCommits: [],
      requiresVerificationRun: false,
      summary: "No matching recent default-branch commits found",
    };
  }
  return {
    status: "candidate-existing-fix",
    matchingCommits,
    requiresVerificationRun: true,
    summary: `Found ${matchingCommits.length} default-branch commit(s) touching target work item or paths`,
  };
}

/**
 * Evaluate the `#1456` single-owner `exploration` pivot decision: short-circuit cleanly
 * when `verify-existing-fix` passes with command evidence; otherwise proceed downstream.
 */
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
      reason:
        input.evidenceSummary ??
        `Existing fix verified via "${input.proofCommand}"`,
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

/** Build bounded `#1456` single-owner exploration scope excluding research/implementation work. */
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
