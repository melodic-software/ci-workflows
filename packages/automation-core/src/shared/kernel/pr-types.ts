import type { SemanticClassifierMode } from "./config-types.ts";
import type { PullRequestState } from "./domain-values.ts";

export type CheckKind = "check" | "code-review-gate";
export type CheckSource = "pr" | "merge_group";
export type CheckState = "SUCCESS" | "SKIPPED" | "NEUTRAL" | "PENDING" | "FAILURE";

export interface CheckRunIR {
  readonly name: string;
  readonly kind: CheckKind;
  readonly state: CheckState;
  readonly url?: string | undefined;
  readonly source?: CheckSource | undefined;
}

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
export type PullRequestMergeMethod = "SQUASH" | "MERGE" | "REBASE";
export type ReviewDecision = "APPROVED" | "REVIEW_REQUIRED" | "CHANGES_REQUESTED" | null;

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
  "intent-change" | "design-change" | "security-critical" | "cost-risk" | "none";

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

export interface OwnerReleaseVerification {
  readonly valid: boolean;
  readonly source?:
    | "owner-review-approval"
    | "owner-release-command"
    | "owner-release-marker"
    | undefined;
  readonly actorLogin?: string | undefined;
  readonly matchedSha?: string | undefined;
  /** The reviews whose question to the owner was on the held commit when the owner released it. */
  readonly answeredReviews?: readonly string[] | undefined;
  readonly reason: string;
}

export type RiskPolicyTier = "allow" | "allow-with-digest" | "hold-critical";

export interface MergeRiskPolicyDecisionSummary {
  readonly tier: RiskPolicyTier;
  readonly holdRequired: boolean;
  readonly digestRequired: boolean;
  readonly ownerReleaseApplied: boolean;
  readonly reasons: readonly string[];
  readonly advisoryNotes: readonly string[];
  readonly digestMarkdown?: string | undefined;
}

export interface MergeRiskPolicyRuntimeContext {
  readonly securityVerdict: string;
  readonly securityFindingsCount: number | null;
  readonly securityReviewInfraFailed?: boolean | undefined;
  readonly codeVerdict: string;
  readonly codeFindingsCount: number | null;
}
