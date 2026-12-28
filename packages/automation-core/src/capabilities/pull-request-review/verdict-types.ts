import type {
  MergeRiskPolicyDecisionSummary,
  MergeRiskPolicyRuntimeContext,
  OwnerReleaseVerification,
  RiskPolicyTier,
  SemanticClassifierOutcome,
} from "#shared/kernel/index.ts";
import type { StickyJudgeProvenance } from "#shared/presentation/index.ts";

import type { CodexCommentInput } from "./codex-comment-parser.ts";
import type {
  HeldReviewVerdicts,
  ReviewFindingRecord,
  ReviewStatePayload,
} from "./incremental-review-types.ts";

export type { ReviewFindingRecord };

export interface CarriedForwardStageInput {
  readonly originSha: string;
  readonly provenance: string;
}

export type JudgedStageKey = "code-review" | "security-review" | "spec-verify";

export interface StageLegOutcomeInput {
  readonly leg: string;
  readonly result?: string | undefined;
  readonly failureClass?: string | undefined;
  readonly laneClass?: string | undefined;
  readonly handoff?: boolean | undefined;
  readonly handoffReason?: string | undefined;
}

export type CoverageMode = "full" | "partitioned" | "risk-prioritized";

export interface PartitionReviewPayload {
  readonly head_sha?: unknown;
  readonly partition_id?: unknown;
  readonly coverage_mode?: unknown;
  readonly files_reviewed?: readonly unknown[];
  readonly verdict?: unknown;
  readonly findings?: readonly ReviewFindingRecord[];
  readonly summary?: unknown;
}

export interface PartitionVerdictEntry {
  readonly leg?: string | undefined;
  readonly data?: PartitionReviewPayload | null | undefined;
}

export interface PartitionContract {
  readonly partitionId: string;
  readonly requiredFilesReviewed?: readonly string[] | undefined;
}

export interface IndexedPartitionContract extends PartitionContract {
  readonly id: string;
}

export interface ValidatePartitionReviewParams {
  readonly stage: "code-review" | "security-review";
  readonly partition: PartitionContract;
  readonly entry: PartitionVerdictEntry | null | undefined;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
}

export interface PartitionValidationResult {
  readonly ok: boolean;
  readonly verdict: string;
  readonly reason: string;
  readonly findings: readonly ReviewFindingRecord[];
}

export interface SpecArtifactCriterion {
  readonly criterion?: unknown;
  readonly status?: unknown;
  readonly exit_code?: unknown;
  readonly proof_command?: unknown;
  readonly evidence?: unknown;
}

export interface SpecArtifactPayload {
  readonly head_sha?: unknown;
  readonly verdict?: unknown;
  readonly criteria_checked?: readonly SpecArtifactCriterion[];
  readonly summary?: unknown;
  readonly harness_problems?: readonly unknown[];
}

export interface CodexReviewReceipt {
  readonly comments?: readonly CodexCommentInput[] | undefined;
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly baseChangedAt?: string | null | undefined;
}

export type CodexAdvisory = Readonly<Partial<Record<"code" | "security", "clean" | "unresolved">>>;

export interface CodexFallbackInput extends CodexReviewReceipt {
  readonly codeClaudeDisabled?: boolean | undefined;
  readonly securityClaudeDisabled?: boolean | undefined;
  readonly codeLegOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly securityLegOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly codePartitionFailureClasses?: Readonly<Record<string, string | null>> | undefined;
  readonly securityPartitionFailureClasses?: Readonly<Record<string, string | null>> | undefined;
  readonly securityFindingOnHead?: boolean | undefined;
}

export interface DegradationContextInput {
  readonly isSameRepo?: boolean | undefined;
  readonly automationDisabled?: boolean | undefined;
  readonly codeReviewDisabled?: boolean | undefined;
  readonly securityReviewDisabled?: boolean | undefined;
  readonly codeProviderDisabled?: boolean | undefined;
  readonly securityProviderDisabled?: boolean | undefined;
  readonly specProviderDisabled?: boolean | undefined;
  readonly codexProviderDisabled?: boolean | undefined;
  readonly specLegOutcomes?: readonly StageLegOutcomeInput[] | undefined;
}

export interface ReducePrPipelineVerdictsParams {
  readonly headSha: string;
  readonly ctxResult: string;
  readonly stage: string;
  readonly runCodeReview: boolean;
  readonly runSecurityReview: boolean;
  readonly runSpecVerify: boolean;
  readonly specEnabled: boolean;
  readonly specSkip: boolean;
  readonly specMode?: string | undefined;
  readonly securitySkipReason?: string | undefined;
  readonly securitySensitive?: boolean | undefined;
  readonly partitions: readonly IndexedPartitionContract[];
  readonly expectedCoverageMode: CoverageMode;
  readonly codeVerdictsByPartition?:
    | Readonly<Record<string, PartitionVerdictEntry | null>>
    | undefined;
  readonly securityVerdictsByPartition?:
    | Readonly<Record<string, PartitionVerdictEntry | null>>
    | undefined;
  readonly specResult?: string | undefined;
  readonly specArtifactData?: SpecArtifactPayload | null | undefined;
  readonly dependabotTier?: string | undefined;
  readonly dependabotCommitsVerified?: boolean | undefined;
  readonly codexFallback?: CodexFallbackInput | undefined;
  readonly codexAdvisoryEnabled?: boolean | undefined;
  readonly codexAdvisoryReceipt?: CodexReviewReceipt | undefined;
  readonly isSameRepo?: boolean | undefined;
  readonly degradation?: DegradationContextInput | undefined;
  readonly judgeProvenanceByStage?:
    | Readonly<Partial<Record<JudgedStageKey, StickyJudgeProvenance>>>
    | undefined;
  readonly codeCarriedForward?: CarriedForwardStageInput | undefined;
  readonly securityCarriedForward?: CarriedForwardStageInput | undefined;
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
  readonly semanticClearConfidenceThreshold?: number | undefined;
  readonly changedPaths?: readonly string[] | undefined;
  readonly mergeRiskEscalated?: boolean | undefined;
  readonly mergeRiskEscalationReasons?: readonly string[] | undefined;
  readonly heldReview?: ReviewStatePayload | null | undefined;
  readonly ownerRelease?: OwnerReleaseVerification | undefined;
  readonly policyDecision?: MergeRiskPolicyDecisionSummary | undefined;
  readonly evaluatePolicy?:
    | ((ctx: MergeRiskPolicyRuntimeContext) => MergeRiskPolicyDecisionSummary)
    | undefined;
}

export interface ReducedFindingSummary {
  readonly lane: "security" | "code";
  readonly severity: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
  readonly action: string;
}

export interface ReducedPipelineVerdicts extends HeldReviewVerdicts {
  readonly codeVerdict: string;
  readonly codeProvenance: string;
  readonly securityVerdict: string;
  readonly securityProvenance: string;
  readonly securitySkipReason: string;
  readonly verifyHold: boolean;
  readonly mergeRiskHold?: boolean | undefined;
  readonly releaseBlocked?: boolean | undefined;
  readonly ownerReleased?: boolean | undefined;
  readonly pipelineOutcome: "fail" | "hold" | "pass";
  readonly shouldSetFailed: boolean;
  readonly failureReasons: readonly string[];
  readonly holdReasons: readonly string[];
  readonly degradedReasons: readonly string[];
  readonly advisoryReasons: readonly string[];
  readonly codexAdvisory?: CodexAdvisory | undefined;
  readonly codeFindingsCount: number | null;
  readonly securityFindingsCount: number | null;
  readonly findingsSummary: readonly ReducedFindingSummary[];
  readonly partitionsEvaluated: number;
  readonly policyTier?: RiskPolicyTier | undefined;
  readonly riskDigestMarkdown?: string | undefined;
}
