export interface PullFileIR {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly sha?: string;
}

export interface PullCommitIR {
  readonly sha: string;
  readonly message: string;
  readonly authorLogin?: string;
}

export interface PullFilesPageResult {
  readonly items: readonly PullFileIR[];
  readonly nextUrl?: string | null;
}

export interface PullCommitsPageResult {
  readonly items: readonly PullCommitIR[];
  readonly nextUrl?: string | null;
}

export interface PullCommitsCursorResult {
  readonly items: readonly PullCommitIR[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export interface PaginatedPullFiles {
  readonly files: readonly PullFileIR[];
  readonly pagesFetched: number;
  readonly totalCount: number;
  readonly capReached: boolean;
  readonly truncated: boolean;
}

export interface PaginatedPullCommits {
  readonly commits: readonly PullCommitIR[];
  readonly pagesFetched: number;
  readonly totalCount: number;
  readonly usedCursorPagination: boolean;
  readonly truncated: boolean;
}

export interface RateLimitDelay {
  readonly delayMs: number;
  readonly source: "retry-after" | "x-ratelimit-reset" | "backoff";
  readonly resetAtIso?: string;
  readonly exceedsBudget: boolean;
}

export interface RetryAttemptError {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly message?: string;
  readonly retryable?: boolean;
}

export interface RetrySuccess<T> {
  readonly value: T;
  readonly attempts: number;
  readonly totalDelayMs: number;
}

export type IssuePriority = "critical" | "high" | "medium" | "low" | "none";

export interface WipCandidateFailureMarker {
  readonly failureClass?: string;
  readonly attempt?: number;
  readonly nextAfter?: string;
}

export interface WipCandidateIssue {
  readonly number: number;
  readonly priority?: IssuePriority;
  readonly labels: readonly string[];
  readonly blockedByCount?: number;
  readonly size?: string;
  readonly latestFailure?: WipCandidateFailureMarker | null;
  readonly isHumanAuthored?: boolean;
  readonly isMainRed?: boolean;
  readonly isChangelog?: boolean;
}

export interface ActiveWipItem {
  readonly issueNumber: number;
  readonly slotId?: string;
}

export interface WipSlotAssignment {
  readonly slotId: string;
  readonly issueNumber: number;
  readonly priority: IssuePriority;
  readonly bypassedConwip: boolean;
}

export interface WipAllocationResult {
  readonly assignments: readonly WipSlotAssignment[];
  readonly activeCount: number;
  readonly maxConcurrent: number;
  readonly availableSlots: number;
  readonly saturated: boolean;
  readonly conwipState: "below-low" | "in-band" | "above-high";
}

export interface ConwipBypassItem {
  readonly number: number;
  readonly labels: readonly string[];
  readonly isHumanAuthored?: boolean;
  readonly isMainRed?: boolean;
  readonly isChangelog?: boolean;
}

export interface ConwipReplenishmentPlan {
  readonly enabled: boolean;
  readonly readyCount: number;
  readonly lowWater: number;
  readonly highWater: number;
  readonly state: "below-low" | "in-band" | "above-high";
  readonly shouldReplenish: boolean;
  readonly targetBatchSize: number;
  readonly gatedReason: string | null;
  readonly bypassAdmittedNumbers: readonly number[];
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

export type ProtectedTriageDomain =
  | "security"
  | "privacy"
  | "auth"
  | "migration"
  | "concurrency";

export type BotTriageDisposition =
  | "auto-resolve"
  | "fix-required"
  | "escalate-human";

export interface BotReviewThreadInput {
  readonly id: string;
  readonly authorLogin: string;
  readonly authorType?: "Bot" | "User" | "Organization" | string;
  readonly isBot?: boolean;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly isOutdated: boolean;
  readonly resolved: boolean;
  readonly severity?:
    | "info"
    | "nit"
    | "style"
    | "warning"
    | "error"
    | "high"
    | "critical";
  readonly category?: string;
}

export interface BotThreadTriageDecision {
  readonly threadId: string;
  readonly disposition: BotTriageDisposition;
  readonly reason: string;
  readonly protectedDomains: readonly ProtectedTriageDomain[];
  readonly autoResolveBlockedByInvariant: boolean;
}

export interface BotTriageSummary {
  readonly decisions: readonly BotThreadTriageDecision[];
  readonly autoResolveIds: readonly string[];
  readonly fixRequiredIds: readonly string[];
  readonly escalateHumanIds: readonly string[];
  readonly invariantProtectedCount: number;
}

export interface ScopeExclusionEntry {
  readonly id: string;
  readonly source: string;
  readonly ruleIds: readonly string[];
  readonly pathPrefixes: readonly string[];
  readonly keywords: readonly string[];
  readonly reason: string;
}

export interface BufferedFindingInput {
  readonly id: string;
  readonly ruleId: string;
  readonly category: string;
  readonly path: string;
  readonly message: string;
  readonly severity?: "info" | "warning" | "error";
  readonly observedAt?: string;
}

export interface RootCauseProposal {
  readonly signature: string;
  readonly kind: "root-cause-fix";
  readonly ruleId: string;
  readonly category: string;
  readonly occurrenceCount: number;
  readonly affectedPaths: readonly string[];
  readonly findingIds: readonly string[];
  readonly proposedAction: string;
}

export interface FindingsAggregationResult {
  readonly proposals: readonly RootCauseProposal[];
  readonly bufferedGroups: readonly {
    readonly signature: string;
    readonly count: number;
    readonly remainingToThreshold: number;
  }[];
  readonly suppressedOutOfScopeIds: readonly string[];
  readonly totalInputCount: number;
}

export type AutoMergeStatus =
  | "eligible"
  | "already-armed"
  | "already-queued"
  | "enqueue"
  | "merge"
  | "disarm"
  | "dequeue"
  | "skipped";

export interface AutoMergePrInput {
  readonly id?: string;
  readonly state?: string;
  readonly isDraft?: boolean;
  readonly isCrossRepository?: boolean;
  readonly headRepoFullName?: string;
  readonly baseRepoFullName?: string;
  readonly headRefOid?: string;
  readonly mergeStateStatus?: string;
  readonly isInMergeQueue?: boolean;
  readonly hasMergeQueue?: boolean;
  readonly autoMergeEnabled?: boolean;
  readonly labels?: readonly (string | { readonly name?: string })[];
  readonly labelsTruncated?: boolean;
  readonly unresolvedThreadCount?: number;
  readonly reviewThreadsTruncated?: boolean;
}

export interface AutoMergeMutationSpec {
  readonly query: string;
  readonly variables: {
    readonly pullRequestId: string;
    readonly expectedHeadOid?: string;
  };
}

export interface AutoMergeEligibilityResult {
  readonly status: AutoMergeStatus;
  readonly shouldEnable: boolean;
  readonly shouldDisable: boolean;
  readonly shouldDequeue: boolean;
  readonly shouldEnqueue: boolean;
  readonly shouldMerge: boolean;
  readonly reason: string;
  readonly blockingReasons: readonly string[];
  readonly matchedHoldLabels: readonly string[];
  readonly unresolvedThreadCount: number;
  readonly mutation: AutoMergeMutationSpec | null;
}

export type UnblockStatus =
  | "eligible"
  | "skipped"
  | "already-attempted-head"
  | "escalate-max-rounds";

export interface UnblockRoundMarkerParseResult {
  readonly totalRounds: number;
  readonly highestRound: number;
  readonly attemptedHeads: readonly string[];
  readonly lastHeadSha: string | null;
}

export interface UnblockEligibilityResult {
  readonly status: UnblockStatus;
  readonly eligible: boolean;
  readonly shouldEscalate: boolean;
  readonly reason: string;
  readonly nextRound: number;
  readonly priorRounds: number;
  readonly maxRounds: number;
  readonly matchedHoldLabels: readonly string[];
  readonly marker: string;
}

export interface UnblockPromptContext {
  readonly prNumber: number | string;
  readonly headSha: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly round: number;
  readonly maxRounds?: number;
  readonly failingChecks?: readonly {
    readonly name?: string;
    readonly conclusion?: string;
    readonly excerpt?: string;
  }[];
  readonly reviewFindings?: readonly {
    readonly severity?: string;
    readonly path?: string;
    readonly line?: number;
    readonly message?: string;
  }[];
  readonly unresolvedThreads?: readonly {
    readonly authorLogin?: string;
    readonly path?: string;
    readonly line?: number;
    readonly body?: string;
  }[];
}
