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

export interface WipCandidateIssue {
  readonly number: number;
  readonly priority?: IssuePriority;
  readonly labels: readonly string[];
  readonly blockedByCount?: number;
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

export interface ConwipReplenishmentPlan {
  readonly readyCount: number;
  readonly lowWater: number;
  readonly highWater: number;
  readonly state: "below-low" | "in-band" | "above-high";
  readonly shouldReplenish: boolean;
  readonly targetBatchSize: number;
}

export type MergeRiskTier = "low" | "medium" | "high" | "critical";

export interface MergeRiskSignal {
  readonly id: string;
  readonly weight: number;
  readonly reason: string;
  readonly matchedPaths: readonly string[];
}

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
