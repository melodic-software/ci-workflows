import type {
  MergeRiskAssessment,
  OwnerReleaseVerification,
  RiskPolicyTier,
  SemanticClassifierOutcome,
} from "#shared/kernel/index.ts";

export type { OwnerReleaseVerification, RiskPolicyTier };

export type ActorTrustLevel =
  "untrusted-external" | "verified-dependabot" | "org-automation-bot" | "trusted-owner";

export interface ActorCommitProvenance {
  readonly authorId?: number | null | undefined;
  readonly authorLogin?: string | undefined;
  readonly authorType?: string | undefined;
  readonly committerId?: number | null | undefined;
  readonly committerLogin?: string | undefined;
  readonly committerType?: string | undefined;
  readonly verified: boolean;
}

export interface ActorTrustInput {
  readonly isSameRepo: boolean;
  readonly authorLogin?: string | undefined;
  readonly authorId?: number | undefined;
  readonly authorIsBot?: boolean | undefined;
  readonly authorAssociation?: string | undefined;
  readonly dependabotCommitsVerified?: boolean | undefined;
  readonly trustedOwnerIds?: readonly number[] | undefined;
  readonly trustedOwnerLogins?: readonly string[] | undefined;
  readonly knownOrgBotLogins?: readonly string[] | undefined;
  readonly commits?: readonly ActorCommitProvenance[] | undefined;
  readonly commitsTruncated?: boolean | undefined;
}

export interface ActorTrustAssessment {
  readonly level: ActorTrustLevel;
  readonly normalizedLogin: string;
  readonly reason: string;
}

export type ChangeDirection =
  | "permission-widening"
  | "control-weakening"
  | "cost-increasing"
  | "control-hardening"
  | "neutral-or-docs"
  | "unknown";

export interface WorkflowDocuments {
  readonly base: unknown;
  readonly head: unknown;
}

export interface RepositoryTrustFacts {
  readonly pinnedFirstPartyActions?: readonly string[] | undefined;
}

export interface DiffHunkSample {
  readonly filename: string;
  readonly addedLines: readonly string[];
  readonly removedLines: readonly string[];
  readonly removedIfBlockLines?: readonly string[] | undefined;
  readonly addedIfBlockLines?: readonly string[] | undefined;
  readonly removedLineNumbers?: readonly number[] | undefined;
  readonly addedLineNumbers?: readonly number[] | undefined;
  readonly documents?: WorkflowDocuments | undefined;
}

export interface ChangeDirectionSignal {
  readonly ruleId: string;
  readonly direction: ChangeDirection;
  readonly filename: string;
  readonly line?: number | undefined;
  readonly isRemovedLine?: boolean | undefined;
  readonly reason: string;
}

export interface ChangeDirectionInput {
  readonly files: readonly {
    readonly filename: string;
    readonly status?: string | null | undefined;
    readonly oldFilename?: string | null | undefined;
    readonly previousFilename?: string | null | undefined;
  }[];
  readonly hunks?: readonly DiffHunkSample[] | undefined;
  readonly repository?: RepositoryTrustFacts | undefined;
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
}

export interface ChangeDirectionAssessment {
  readonly direction: ChangeDirection;
  readonly signals: readonly ChangeDirectionSignal[];
  readonly summary: string;
}

export type BlastRadius =
  "reversible-local" | "reversible-ci" | "trust-root-control-plane" | "irreversible-live-prod";

export interface BlastRadiusFileInput {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
  readonly status?: string | null | undefined;
}

export interface BlastRadiusInput {
  readonly files: readonly BlastRadiusFileInput[];
  readonly criticalPaths?: readonly string[] | undefined;
  readonly trustRootPaths?: readonly string[] | undefined;
  readonly digestPaths?: readonly string[] | undefined;
}

export interface BlastRadiusAssessment {
  readonly radius: BlastRadius;
  readonly matchedCriticalPaths: readonly string[];
  readonly matchedTrustRootPaths: readonly string[];
  readonly matchedDigestPaths: readonly string[];
  readonly reason: string;
}

export interface OwnerReleasePolicyConfig {
  readonly allowOwnerReviewApproval?: boolean | undefined;
  readonly allowOwnerReleaseCommand?: string | undefined;
  readonly requireExactHeadSha?: boolean | undefined;
}

export interface OwnerReleaseReviewInput {
  readonly authorLogin?: string | undefined;
  readonly authorId?: number | undefined;
  readonly state: string;
  readonly commitId?: string | undefined;
  readonly submittedAt?: string | undefined;
}

export interface OwnerReleaseCommentInput {
  readonly authorLogin?: string | undefined;
  readonly authorId?: number | undefined;
  readonly body: string;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly performedViaGithubApp?: boolean | undefined;
}

export interface OwnerReleaseVerificationInput {
  readonly expectedHeadSha: string;
  readonly reviews?: readonly OwnerReleaseReviewInput[] | undefined;
  readonly comments?: readonly OwnerReleaseCommentInput[] | undefined;
  readonly trustedOwnerIds?: readonly number[] | undefined;
  readonly trustedOwnerLogins?: readonly string[] | undefined;
  readonly holdCreatedAt?: string | undefined;
  readonly escalatedReviews?: readonly string[] | undefined;
  readonly policy?: OwnerReleasePolicyConfig | undefined;
}

export interface MergeRiskPolicyConfig {
  readonly criticalPaths?: readonly string[] | undefined;
  readonly trustRootPaths?: readonly string[] | undefined;
  readonly digestPaths?: readonly string[] | undefined;
  readonly requireZeroSecurityWarningsForDigest?: boolean | undefined;
  readonly requireVerifiedSecurityPass?: boolean | undefined;
  readonly holdOwnerCostIncrease?: boolean | undefined;
  readonly ownerRelease?: OwnerReleasePolicyConfig | undefined;
}

export interface EvaluateMergeRiskPolicyInput {
  readonly headSha?: string | undefined;
  readonly actor: ActorTrustInput;
  readonly files: readonly BlastRadiusFileInput[];
  readonly hunks?: readonly DiffHunkSample[] | undefined;
  readonly repository?: RepositoryTrustFacts | undefined;
  readonly deterministicAssessment?: MergeRiskAssessment | undefined;
  readonly semanticClassifierOutcome?: SemanticClassifierOutcome | undefined;
  readonly securityVerdict?: string | undefined;
  readonly securityFindingsCount?: number | null | undefined;
  readonly securityReviewInfraFailed?: boolean | undefined;
  readonly codeVerdict?: string | undefined;
  readonly codeFindingsCount?: number | null | undefined;
  readonly dependabotAutoSkip?: boolean | undefined;
  readonly filesTruncated?: boolean | undefined;
  readonly commitsTruncated?: boolean | undefined;
  readonly ownerRelease?: OwnerReleaseVerificationInput | undefined;
  readonly config?: MergeRiskPolicyConfig | undefined;
}

export interface MergeRiskPolicyDecision {
  readonly tier: RiskPolicyTier;
  readonly holdRequired: boolean;
  readonly digestRequired: boolean;
  readonly ownerReleaseApplied: boolean;
  readonly actorTrust: ActorTrustAssessment;
  readonly changeDirection: ChangeDirectionAssessment;
  readonly blastRadius: BlastRadiusAssessment;
  readonly ownerRelease?: OwnerReleaseVerification | undefined;
  readonly reasons: readonly string[];
  readonly advisoryNotes: readonly string[];
}

export interface RiskDigestPayload {
  readonly schemaVersion: 1;
  readonly repository: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly tier: RiskPolicyTier;
  readonly actorTrust: ActorTrustLevel;
  readonly changeDirection: ChangeDirection;
  readonly blastRadius: BlastRadius;
  readonly ownerReleaseApplied: boolean;
  readonly ownerReleaseActor?: string | undefined;
  readonly reasons: readonly string[];
  readonly touchedCriticalOrDigestPaths: readonly string[];
  readonly generatedAt: string;
}
