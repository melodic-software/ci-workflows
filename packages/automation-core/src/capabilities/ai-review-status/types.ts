import type { OwnerReleaseVerification, RiskPolicyTier } from "#shared/kernel/index.ts";

export type { OwnerReleaseVerification, RiskPolicyTier };

export const DEFAULT_AI_REVIEW_STATUS_CONTEXT = "AI Review";
export const DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH = 140;
export const DEFAULT_DEPENDABOT_DAILY_LIMIT = 30;
export const AUTOMATION_OFF_PROVENANCE = "automation-off-deterministic";
export const DEGRADED_DETERMINISTIC_PROVENANCE = "degraded-deterministic";

export type CommitStatusState = "success" | "failure" | "pending" | "error";

export type AiReviewStatusAction = "publish" | "skip";

export type StageKey = "code" | "security" | "spec";

export type StageVerdictValue =
  "pass" | "fail" | "changes-requested" | "hold" | "escalate" | "skip" | "missing";

export type StageSkipKind =
  "none" | "intentional-policy" | "stage-disabled" | "degraded" | "unexpected" | "error";

export type DegradationKind =
  | "none"
  | "service-outage"
  | "usage-limit"
  | "kill-switch"
  | "provider-disabled"
  | "automation-off";

export type DependabotStatusOutcome =
  "reviewed" | "low-risk-auto-skip" | "switch-off" | "daily-limit-reached";

export type RequestedReviewScope = "all" | "code-review" | "security-review" | "spec-verify";

export type ReviewTriggerKind = "automated" | "manual-dispatch" | "merge-group" | "status-retry";

export type AiReviewStatusReasonCode =
  | "invalid-head-sha"
  | "untrusted-fork-or-author"
  | "head-sha-superseded"
  | "draft-pr"
  | "base-ref-retargeted"
  | "partial-single-stage-review"
  | "merge-group-sha-mismatch"
  | "merge-group-propagated"
  | "exempt-bot-verified"
  | "exempt-bot-unverified"
  | "dependabot-commits-unverified"
  | "dependabot-low-risk-skip"
  | "dependabot-critical-hold"
  | "dependabot-switch-off"
  | "dependabot-switch-off-critical"
  | "dependabot-daily-limit-fail-open"
  | "dependabot-daily-limit-critical"
  | "stage-failed"
  | "unexpected-stage-skip"
  | "degraded-non-critical-fail-open"
  | "degraded-critical-fail-open"
  | "degraded-critical-fail-closed"
  | "degraded-fail-closed"
  | "hold-critical"
  | "owner-release-cleared"
  | "allow-with-digest"
  | "pipeline-failed"
  | "review-passed";

export interface StageVerdictInput {
  readonly verdict: StageVerdictValue;
  readonly skipKind?: StageSkipKind | undefined;
  readonly skipReason?: string | undefined;
  readonly provenance?: string | undefined;
  readonly blocking?: boolean | undefined;
}

export interface ReviewStageVerdictsInput {
  readonly code: StageVerdictInput;
  readonly security: StageVerdictInput;
  readonly spec?: StageVerdictInput | undefined;
}

export interface ExemptBotStatusInput {
  readonly candidate?: boolean | undefined;
  readonly botKind?: "release-bot" | "standards-sync-bot" | "custom" | undefined;
  readonly rawLogin?: string | undefined;
  readonly exemptBotVerified: boolean;
  readonly verificationReason?: string | undefined;
}

export interface DependabotStatusInput {
  readonly isDependabot: boolean;
  readonly commitsVerified?: boolean | undefined;
  readonly outcome?: DependabotStatusOutcome | undefined;
  readonly dailyReviewCount?: number | undefined;
  readonly dailyLimit?: number | undefined;
}

export interface DegradationStatusInput {
  readonly kind: DegradationKind;
  readonly reason?: string | undefined;
  readonly degradedStages?: readonly StageKey[] | undefined;
}

export interface MergeGroupStatusInput {
  readonly headSha: string;
  readonly verifiedPrHeadSha: string;
  readonly verifiedPrStatusState?: CommitStatusState | undefined;
  readonly verifiedPrDescription?: string | undefined;
}

export interface PriorCommitStatusSnapshot {
  readonly sha: string;
  readonly state: CommitStatusState;
  readonly context?: string | undefined;
}

export interface EvaluateAiReviewStatusInput {
  readonly headSha: string;
  readonly isSameRepo: boolean;
  readonly authorTrusted?: boolean | undefined;
  readonly isDraft?: boolean | undefined;
  readonly supersededByHeadSha?: string | undefined;
  readonly currentBaseRef?: string | undefined;
  readonly reviewedBaseRef?: string | undefined;
  readonly retargetedWithoutReview?: boolean | undefined;
  readonly requestedStage?: RequestedReviewScope | undefined;
  readonly executionScope?: "full" | "single-stage" | undefined;
  readonly triggerKind?: ReviewTriggerKind | undefined;
  readonly priorStatusAttemptFailed?: boolean | undefined;
  readonly priorStatusMissing?: boolean | undefined;
  readonly existingStatusForHeadSha?: PriorCommitStatusSnapshot | undefined;
  readonly mergeGroup?: MergeGroupStatusInput | undefined;
  readonly exemptBot?: ExemptBotStatusInput | undefined;
  readonly dependabot?: DependabotStatusInput | undefined;
  readonly degradation?: DegradationStatusInput | undefined;
  readonly stages?: ReviewStageVerdictsInput | undefined;
  readonly pipelineOutcome?: "pass" | "hold" | "fail" | undefined;
  readonly policyTier?: RiskPolicyTier | undefined;
  readonly securitySensitive?: boolean | undefined;
  readonly criticalPath?: boolean | undefined;
  readonly mergeRiskHold?: boolean | undefined;
  readonly verifyHold?: boolean | undefined;
  readonly holdReasons?: readonly string[] | undefined;
  readonly ownerRelease?: OwnerReleaseVerification | undefined;
  readonly targetUrl?: string | undefined;
}

export interface AiReviewStatusConfig {
  readonly context?: string | undefined;
  readonly targetUrl?: string | undefined;
  readonly maxDescriptionLength?: number | undefined;
  readonly holdState?: "failure" | "pending" | undefined;
  readonly retargetState?: "pending" | "failure" | undefined;
  readonly draftMode?: "skip" | "pending" | undefined;
  readonly partialManualReviewPolicy?: "skip" | "pending" | undefined;
  readonly dependabotDailyLimit?: number | undefined;
  readonly criticalPathDegradedPolicy?: "fail-closed" | "fail-open" | undefined;
  readonly nonCriticalPathDegradedPolicy?: "fail-open" | "fail-closed" | undefined;
}

export interface ResolvedAiReviewStatusConfig {
  readonly context: string;
  readonly targetUrl?: string | undefined;
  readonly maxDescriptionLength: number;
  readonly holdState: "failure" | "pending";
  readonly retargetState: "pending" | "failure";
  readonly draftMode: "skip" | "pending";
  readonly partialManualReviewPolicy: "skip" | "pending";
  readonly dependabotDailyLimit: number;
  readonly criticalPathDegradedPolicy: "fail-closed" | "fail-open";
  readonly nonCriticalPathDegradedPolicy: "fail-open" | "fail-closed";
}

export const DEFAULT_AI_REVIEW_STATUS_CONFIG: ResolvedAiReviewStatusConfig = Object.freeze({
  context: DEFAULT_AI_REVIEW_STATUS_CONTEXT,
  maxDescriptionLength: DEFAULT_MAX_STATUS_DESCRIPTION_LENGTH,
  holdState: "failure",
  retargetState: "pending",
  draftMode: "skip",
  partialManualReviewPolicy: "skip",
  dependabotDailyLimit: DEFAULT_DEPENDABOT_DAILY_LIMIT,
  criticalPathDegradedPolicy: "fail-closed",
  nonCriticalPathDegradedPolicy: "fail-open",
});

export interface CommitStatusTarget {
  readonly sha: string;
  readonly kind: "pull-request" | "merge-group";
}

export interface AiReviewStatusDecision {
  readonly action: AiReviewStatusAction;
  readonly state: CommitStatusState | null;
  readonly reasonCode: AiReviewStatusReasonCode;
  readonly context: string;
  readonly description: string;
  readonly targets: readonly CommitStatusTarget[];
  readonly targetUrl?: string | undefined;
  readonly requiresFreshReview: boolean;
  readonly idempotentRetry: boolean;
  readonly auditNotes: readonly string[];
}

export interface CommitStatusPublicationRequest {
  readonly sha: string;
  readonly state: CommitStatusState;
  readonly context: string;
  readonly description: string;
  readonly targetUrl?: string | undefined;
}

export interface CommitStatusPublicationReceipt {
  readonly published: boolean;
  readonly sha: string;
  readonly state: CommitStatusState;
  readonly context: string;
  readonly id?: string | undefined;
  readonly url?: string | undefined;
  readonly alreadyPosted?: boolean | undefined;
}

export type PublishCommitStatusFn = (
  request: CommitStatusPublicationRequest,
) => Promise<CommitStatusPublicationReceipt>;

export interface CommitStatusPublisher {
  readonly publishStatus: PublishCommitStatusFn;
}

export interface AiReviewStatusExecutionResult {
  readonly decision: AiReviewStatusDecision;
  readonly receipts: readonly CommitStatusPublicationReceipt[];
}
