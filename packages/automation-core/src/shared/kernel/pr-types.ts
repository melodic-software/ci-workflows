/**
 * Pure pull-request pipeline IR and soundness-verdict types.
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

import type { SemanticClassifierMode } from "./config-types.ts";
import type { PullRequestState } from "./domain-values.ts";

export type CheckKind = "check" | "code-review-gate";
export type CheckSource = "pr" | "merge_group";
export type CheckState =
  "SUCCESS" | "SKIPPED" | "NEUTRAL" | "PENDING" | "FAILURE";

export interface CheckRunIR {
  readonly name: string;
  readonly kind: CheckKind;
  readonly state: CheckState;
  readonly url?: string | undefined;
  readonly source?: CheckSource | undefined;
}

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
export type PullRequestMergeMethod = "SQUASH" | "MERGE" | "REBASE";
export type ReviewDecision =
  "APPROVED" | "REVIEW_REQUIRED" | "CHANGES_REQUESTED" | null;

export interface AutoMergeSnapshot {
  readonly enabled: boolean;
  readonly mergeMethod?: PullRequestMergeMethod | undefined;
}

export interface ReviewThreadIR {
  readonly id: string;
  readonly resolved: boolean;
  readonly outdated: boolean;
  readonly path?: string | undefined;
}

export interface PrSnapshotIR {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly mergeable: MergeableState;
  readonly reviewDecision: ReviewDecision;
  readonly checks: readonly CheckRunIR[];
  readonly unresolvedThreads: readonly ReviewThreadIR[];
  readonly hadPreviousPassingCi: boolean;
  readonly ownerGatePending: boolean;
  readonly isInMergeQueue?: boolean | undefined;
  readonly autoMergeRequest?: AutoMergeSnapshot | null | undefined;
}

export interface CiClean {
  readonly status: "clean";
  readonly checks: readonly (CheckRunIR & {
    readonly state: "SUCCESS" | "SKIPPED" | "NEUTRAL";
  })[];
}

export interface ReadyPrProof {
  readonly mergeability: "clear";
  readonly threads: readonly [];
  readonly ci: CiClean;
  readonly gate: {
    readonly state: "OPEN";
    readonly isDraft: false;
    readonly ownerGatePending: false;
    readonly reviewDecision: Exclude<
      ReviewDecision,
      "CHANGES_REQUESTED" | "REVIEW_REQUIRED"
    >;
  };
}

export interface ReadyPr {
  readonly status: "READY";
  readonly exitCode: 0;
  readonly number: number;
  readonly headSha: string;
  readonly proof: ReadyPrProof;
}

export type BlockerTier = "conflicts" | "threads" | "ci" | "merge-gate";

export interface BlockedPr {
  readonly status: "BLOCKED";
  readonly exitCode: 2 | 3 | 4 | 5;
  readonly number: number;
  readonly headSha: string;
  readonly tier: BlockerTier;
  readonly reasons: readonly string[];
  readonly hadPreviousPassingCi: boolean;
}

export interface WaitingPr {
  readonly status: "WAITING";
  readonly exitCode: 6;
  readonly number: number;
  readonly headSha: string;
  readonly pendingChecks: readonly string[];
  readonly ownerGatePending: boolean;
}

export type PrVerdict = ReadyPr | BlockedPr | WaitingPr;

export interface StackFrontierVerdict {
  readonly frontierPr: number | null;
  readonly verdicts: readonly PrVerdict[];
}

export interface PullFileIR {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly sha?: string | undefined;
}

export interface PullCommitIR {
  readonly sha: string;
  readonly message: string;
  readonly authorLogin?: string | undefined;
}

export interface MergeRiskSignal {
  readonly id: string;
  readonly weight: number;
  readonly reason: string;
  readonly matchedPaths: readonly string[];
}

export type MergeRiskTier = "low" | "medium" | "high" | "critical";

export interface MergeRiskAssessment {
  readonly score: number;
  readonly tier: MergeRiskTier;
  readonly signals: readonly MergeRiskSignal[];
  readonly escalateToLlm: boolean;
  readonly escalationReasons: readonly string[];
  readonly filesAnalyzed: number;
  readonly totalChangedLines: number;
  readonly truncated: boolean;
}

export interface SpecVerifySkipDecision {
  readonly skip: boolean;
  readonly reason: string;
  readonly unskippedPaths: readonly string[];
}

export interface SecurityReviewSkipDecision {
  readonly skip: boolean;
  readonly reason: string;
  readonly unskippedPaths: readonly string[];
}

export type SemanticRiskAxis =
  | "intent-change"
  | "design-change"
  | "security-critical"
  | "cost-risk"
  | "none";

export interface SemanticClassifierVerdictRecord {
  readonly head_sha: string;
  readonly humanReviewRequired: boolean;
  readonly axis: SemanticRiskAxis;
  readonly confidence: number;
  readonly scopeDeltaChanged: boolean;
  readonly breakGlassApproved: boolean;
  readonly rationale: string;
  readonly evidencePaths?: readonly string[] | undefined;
}

export interface SemanticClassifierOutcome {
  readonly mode: SemanticClassifierMode;
  readonly status: "skip" | "pass" | "advisory-hold" | "hold";
  readonly humanReviewRequired: boolean;
  readonly axis: SemanticRiskAxis;
  readonly confidence: number;
  readonly scopeDeltaChanged: boolean;
  readonly policySelfEdit: boolean;
  readonly breakGlassApplied: boolean;
  readonly reason: string;
}
