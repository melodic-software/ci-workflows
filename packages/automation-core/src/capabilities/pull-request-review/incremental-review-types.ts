import { FIRST_PARTY_WORKFLOW_REFS } from "#shared/code-hosting/index.ts";
import type {
  IncrementalFollowUpMode,
  MergeRiskTier,
  ResolvedIncrementalConfig,
  SemanticClassifierOutcome,
  StageIncrementalConfig,
} from "#shared/kernel/index.ts";
import type { StickyJudgeProvenance } from "#shared/presentation/index.ts";

import type { ReviewWait } from "./review-wait.ts";
import type { SecurityReviewFileInput } from "./security-review-skip.ts";

export const REVIEW_STATE_SCHEMA_VERSION = 2 as const;
export const CARRIED_FORWARD_PROVENANCE_PREFIX = "carried-forward:";
export const REVIEW_WORKFLOW_PATH = ".github/workflows/review-pull-request.yml";
export const REVIEW_WORKFLOW_BRANCH = FIRST_PARTY_WORKFLOW_REFS.branch;

export function buildCanonicalReviewWorkflowRef(
  workflowsRepository: string,
  ref: string = REVIEW_WORKFLOW_BRANCH,
): string {
  return `${workflowsRepository}/${REVIEW_WORKFLOW_PATH}@${ref}`;
}

export interface PriorReviewRunWorkflowOptions {
  readonly workflowsRepository?: string | undefined;
}

export const BASE_BRANCH_REVIEW_EVENTS = Object.freeze({
  DISPATCH: "workflow_dispatch",
  WORKFLOW_RUN: "workflow_run",
});

export type ReviewRunOrigin = "pr-head" | "base-branch-trusted" | "invalid";
export type ReviewArtifactKind = "pass-state" | "non-pass-state";

export interface ReviewFindingRecord {
  readonly severity?: unknown;
  readonly path?: unknown;
  readonly line?: unknown;
  readonly message?: unknown;
  readonly remediation?: unknown;
  readonly suggestion?: unknown;
}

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
  readonly skip_reason?: string | undefined;
  readonly findings_count: number | null;
  readonly partitions: readonly ReviewStatePartition[];
}

export interface HeldReviewVerdicts {
  readonly specStatus: string;
  readonly specProvenance: string;
  readonly specBlocking?: boolean | undefined;
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
  readonly judgeProvenance?: StickyJudgeProvenance | undefined;
}

export interface UnseenFileRecord {
  readonly filename: string;
  readonly oldFilename?: string | undefined;
  readonly reason: string;
  readonly skipped?: true | undefined;
  readonly control?: true | undefined;
}

export interface ReviewStatePayload {
  readonly held?: HeldReviewVerdicts | undefined;
  readonly waiting?: (ReviewWait & HeldReviewVerdicts) | undefined;
  readonly comment_digest?: string | undefined;
  readonly release_offered?: boolean | undefined;
  readonly released?: string | undefined;
  readonly schema_version: typeof REVIEW_STATE_SCHEMA_VERSION;
  readonly repository: string;
  readonly pr_number: number;
  readonly run_id: number;
  readonly run_attempt: number;
  readonly round: number;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly merge_base: string;
  readonly merge_base_tree?: string | undefined;
  readonly head_sha: string;
  readonly origin_security_reviewed_sha: string;
  readonly merge_risk_tier: MergeRiskTier;
  readonly policy_digest: string;
  readonly security_reviewed_separately?: boolean | undefined;
  readonly coverage_complete?: boolean | undefined;
  readonly unseen_files?: readonly UnseenFileRecord[] | undefined;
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
  readonly display_title?: string | null | undefined;
  readonly status?: string | undefined;
  readonly conclusion?: string | null | undefined;
  readonly head_sha?: string | undefined;
  readonly repository?: { readonly full_name?: string | undefined } | undefined;
  readonly head_repository?: { readonly full_name?: string | undefined } | undefined;
  readonly pull_requests?: readonly { readonly number?: number | undefined }[] | undefined;
  readonly referenced_workflows?: readonly ReferencedWorkflowRecord[] | undefined;
}

export interface PriorCheckRunRecord {
  readonly name?: string | undefined;
  readonly status?: string | undefined;
  readonly conclusion?: string | null | undefined;
  readonly head_sha?: string | undefined;
  readonly details_url?: string | null | undefined;
  readonly app?: { readonly slug?: string | undefined } | null | undefined;
}

export interface PriorWorkflowJobRecord {
  readonly id?: number | undefined;
  readonly run_id?: number | undefined;
  readonly run_attempt?: number | undefined;
  readonly conclusion?: string | null | undefined;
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
  readonly workflowsRepository?: string | undefined;
  readonly run: PriorWorkflowRunRecord;
  readonly checkRuns: readonly PriorCheckRunRecord[];
  readonly attemptJobs: readonly PriorWorkflowJobRecord[];
  readonly artifacts: readonly PriorArtifactRecord[];
}

export interface PriorRunVerificationResult {
  readonly valid: boolean;
  readonly reason: string;
  readonly artifactName: string;
  readonly artifactId: number | null;
  readonly artifactKind: ReviewArtifactKind | null;
  readonly reviewedHeadSha: string;
}

export interface ValidatePriorReviewStateParams {
  readonly state: unknown;
  readonly repository: string;
  readonly prNumber: number;
  readonly expectedRunId: number;
  readonly expectedRunAttempt: number;
  readonly expectedHeadSha: string;
  readonly baseRef: string;
  readonly mergeBase: string;
  readonly currentPolicyDigest: string;
  readonly releaseHeadSha?: string;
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
  readonly incremental: ResolvedIncrementalConfig;
  readonly dependabotTier?: string | undefined;
  readonly securityReviewWillRun?: boolean | undefined;
  readonly priorState: ReviewStatePayload | null;
  readonly priorHeadIsAncestor: boolean;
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
