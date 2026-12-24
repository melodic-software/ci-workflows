/**
 * Pure TypeScript contracts for zero-trust artifact-backed incremental & convergent PR review.
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

import type {
  IncrementalFollowUpMode,
  MergeRiskTier,
  StageIncrementalConfig,
} from "#shared/kernel/index.ts";

import type { SecurityReviewFileInput } from "./security-review-skip.ts";
import type { ReviewFindingRecord } from "./verdict-types.ts";

/** Version 1 could follow a run without a code review, so it doesn't prove the whole change. */
export const REVIEW_STATE_SCHEMA_VERSION = 2 as const;
export const CARRIED_FORWARD_PROVENANCE_PREFIX = "carried-forward:";
/** The workflow file that starts the reviews in every repository. */
export const REVIEW_CALLER_PATH = ".github/workflows/on-pull-request-review.yml";
export const CANONICAL_REVIEW_WORKFLOW_REF =
  "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";

export interface ReviewStatePartition {
  readonly partition_id: string;
  readonly content_hash: string;
  readonly files: readonly string[];
  readonly verdict: string;
  readonly provenance: string;
  readonly findings: readonly ReviewFindingRecord[];
}

export interface ReviewStateStageSnapshot {
  readonly verdict: string;
  readonly provenance: string;
  /** Why the stage did not run, when a rule and not a switch skipped it. */
  readonly skip_reason?: string | undefined;
  readonly findings_count: number;
  readonly partitions: readonly ReviewStatePartition[];
}

export interface ReviewStatePayload {
  readonly schema_version: typeof REVIEW_STATE_SCHEMA_VERSION;
  readonly repository: string;
  readonly pr_number: number;
  readonly run_id: number;
  readonly run_attempt: number;
  readonly round: number;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly merge_base: string;
  readonly head_sha: string;
  readonly origin_security_reviewed_sha: string;
  readonly merge_risk_tier: MergeRiskTier;
  readonly policy_digest: string;
  /** Changed files that no reviewer was shown in full. Missing when that is unknown. */
  readonly unseen_files?:
    | readonly { readonly filename: string; readonly reason: string }[]
    | undefined;
  readonly code_review: ReviewStateStageSnapshot;
  readonly security_review: ReviewStateStageSnapshot;
}

export interface ReferencedWorkflowRecord {
  readonly path?: string | undefined;
  readonly sha?: string | undefined;
  readonly ref?: string | undefined;
}

export interface PriorWorkflowRunRecord {
  readonly id: number;
  readonly run_attempt: number;
  readonly path?: string | undefined;
  readonly event?: string | undefined;
  readonly head_branch?: string | null | undefined;
  readonly status?: string | undefined;
  readonly conclusion?: string | null | undefined;
  readonly head_sha?: string | undefined;
  readonly repository?: { readonly full_name?: string | undefined } | undefined;
  readonly head_repository?: { readonly full_name?: string | undefined } | undefined;
  readonly pull_requests?: readonly { readonly number?: number | undefined }[] | undefined;
  readonly referenced_workflows?: readonly ReferencedWorkflowRecord[] | undefined;
}

export interface PriorCheckRunRecord {
  readonly status?: string | undefined;
  readonly conclusion?: string | null | undefined;
  readonly head_sha?: string | undefined;
  readonly details_url?: string | null | undefined;
  readonly html_url?: string | null | undefined;
  readonly app?: { readonly slug?: string | undefined } | null | undefined;
}

export interface PriorArtifactRecord {
  readonly id?: number | undefined;
  readonly name?: string | undefined;
  readonly expired?: boolean | undefined;
}

export interface VerifyPriorRunParams {
  readonly repository: string;
  readonly prNumber: number;
  readonly baseRef: string;
  readonly run: PriorWorkflowRunRecord;
  readonly checkRuns: readonly PriorCheckRunRecord[];
  readonly artifacts: readonly PriorArtifactRecord[];
}

export interface PriorRunVerificationResult {
  readonly valid: boolean;
  readonly reason: string;
  readonly artifactName: string;
  readonly artifactId: number | null;
}

export interface ValidatePriorReviewStateParams {
  readonly state: unknown;
  readonly repository: string;
  readonly prNumber: number;
  readonly expectedRunId: number;
  readonly expectedRunAttempt: number;
  /** Head commit of the run, or empty for a hand-started run, which has that of the base. */
  readonly expectedHeadSha: string;
  readonly baseRef: string;
  readonly mergeBase: string;
  readonly currentPolicyDigest: string;
}

export interface PriorReviewStateValidationResult {
  readonly valid: boolean;
  readonly reason: string;
  readonly state: ReviewStatePayload | null;
}

export interface EvaluateSecurityCarryForwardParams {
  readonly incremental: StageIncrementalConfig;
  readonly eventName: string;
  readonly dependabotTier: string;
  readonly priorState: ReviewStatePayload | null;
  readonly originIsAncestor: boolean;
  readonly currentMergeRiskTier: MergeRiskTier;
  readonly deltaFiles: readonly SecurityReviewFileInput[];
  readonly filesTruncated: boolean;
  readonly commitsTruncated: boolean;
}

export interface SecurityCarryForwardDecision {
  readonly carryForward: boolean;
  readonly reason: string;
  readonly originSha: string;
  readonly provenance: string;
  readonly unallowedPaths: readonly string[];
}

export interface CurrentCodePartitionInput {
  readonly id: string;
  readonly partitionId: string;
  readonly contentHash: string;
  readonly files: readonly string[];
}

export interface IncrementalCodePartitionPlan {
  readonly id: string;
  readonly partitionId: string;
  readonly contentHash: string;
  readonly files: readonly string[];
  readonly cached: boolean;
  readonly provenance: string;
  readonly priorFindings: readonly ReviewFindingRecord[];
}

export interface PlanIncrementalCodeReviewParams {
  readonly incremental: StageIncrementalConfig;
  readonly priorState: ReviewStatePayload | null;
  readonly partitions: readonly CurrentCodePartitionInput[];
}

export interface IncrementalCodeReviewPlan {
  readonly enabled: boolean;
  readonly round: number;
  readonly effectiveFollowUpMode: IncrementalFollowUpMode;
  readonly priorHeadSha: string;
  readonly allPartitionsCached: boolean;
  readonly cachedPartitionIds: readonly string[];
  readonly activePartitionIds: readonly string[];
  readonly partitions: readonly IncrementalCodePartitionPlan[];
  readonly carriedForwardProvenance: string;
}
