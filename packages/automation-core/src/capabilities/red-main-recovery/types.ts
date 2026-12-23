/**
 * Pure TypeScript contracts for `red-main-recovery`.
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

export type RedMainRemedy = "rollback" | "fail-forward";
export type CommitCheckStatus =
  "green" | "red" | "red-unconfirmed" | "untested";
export type RecoveryDecisionKind =
  "auto-revert" | "fix-forward" | "escalate-human";

export interface RedMainRecoveryConfig {
  readonly dryRun: boolean;
  readonly dailyCap: number;
  readonly maxCulpritAgeHours: number;
  readonly remedy: RedMainRemedy;
  readonly requireConfirmedRerun: boolean;
}

export interface WorkflowJobEvidence {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
  readonly failedSteps?: readonly string[] | undefined;
}

export interface RunAttemptEvidence {
  readonly attempt: number;
  readonly conclusion: string;
  readonly failingChecks: readonly string[];
}

export interface FailureConfirmationResult {
  readonly confirmed: boolean;
  readonly reason: string;
  readonly overlappingChecks: readonly string[];
}

export interface FirstParentCommitEntry {
  readonly sha: string;
  readonly parentSha: string | null;
}

export interface CulpritAttributionResult {
  readonly culpritSha: string | null;
  readonly transitions: readonly string[];
  readonly untested: readonly string[];
  readonly reason: string;
}

export interface CulpritMetadata {
  readonly sha: string;
  readonly message: string;
  readonly mergedAt: string;
  readonly prNumber?: number | undefined;
  readonly enqueuerLogin?: string | undefined;
  readonly labels?: readonly string[] | undefined;
}

export interface RecoveryDecisionInput {
  readonly culprit: CulpritMetadata;
  readonly trustedEnqueuers: readonly string[];
  readonly config: RedMainRecoveryConfig;
  readonly nowIso: string;
  readonly revertsInLast24h: number;
  readonly alreadyDecided: boolean;
  readonly platformFaultReason?: string | undefined;
  readonly revertAppliesCleanly: boolean | null;
  /** Whether the caller can get a token that may push the revert branch. */
  readonly canPushRevert: boolean;
}

export interface RecoveryDecisionResult {
  readonly decision: RecoveryDecisionKind;
  readonly reasons: readonly string[];
}

export interface SignedRevertPlan {
  readonly branchName: string;
  readonly culpritSha: string;
  readonly prTitle: string;
  readonly commitMessage: string;
  readonly prBody: string;
  readonly revertPrLabels: readonly string[];
  readonly culpritPrLabel: string;
  readonly revertMarker: string;
  readonly reinstateIssueTitle: string;
}

export interface OpenDemotionIssueRef {
  readonly number: number;
  readonly title: string;
  readonly failingSha: string;
  readonly createdAt: string;
}

export interface ClearedDemotionResult {
  readonly clearedIssueNumbers: readonly number[];
  readonly remainingIssueNumbers: readonly number[];
}
