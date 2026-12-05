export type * from "./shared/policy-types.js";
export type * from "./shared/types.js";
export * from "./slices/checks/index.js";
export * from "./slices/config/index.js";
export * from "./slices/dossier/index.js";
export * from "./slices/intake/index.js";
export * from "./slices/observability/index.js";
export * from "./slices/pr-pipeline/dependabot-tier.js";
export * from "./slices/pr-pipeline/unblock.js";

import type {
  ActiveWipItem,
  AutoMergeEligibilityResult,
  AutoMergeMutationSpec,
  AutoMergePrInput,
  BotReviewThreadInput,
  BotThreadTriageDecision,
  BotTriageSummary,
  BufferedFindingInput,
  ConwipBypassItem,
  ConwipReplenishmentPlan,
  FindingsAggregationResult,
  MergeRiskAssessment,
  PaginatedPullCommits,
  PaginatedPullFiles,
  ProtectedTriageDomain,
  PullCommitsCursorResult,
  PullCommitsPageResult,
  PullFileIR,
  PullFilesPageResult,
  RateLimitDelay,
  RetrySuccess,
  ScopeExclusionEntry,
  SpecVerifySkipDecision,
  WipAllocationResult,
  WipCandidateIssue,
} from "./shared/policy-types.js";

import type {
  AgentAdapter,
  AgentInvocation,
  AgentUsage,
  CheckRunIR,
  CheckState,
  FailureClass,
  FailureDetail,
  PrSnapshotIR,
  PrVerdict,
  Result,
  ReviewDecision,
  ReviewThreadIR,
  SandboxPolicy,
  StackFrontierVerdict,
  StageContext,
  StageHandler,
  StageMiddleware,
  StageReport,
} from "./shared/types.js";

export declare const FAILURE_CLASSES: ReadonlySet<FailureClass>;
export declare function ok<T>(value: T): {
  readonly ok: true;
  readonly value: T;
};
export declare function err(detail: {
  readonly code: FailureClass;
  readonly message: string;
  readonly retryable?: boolean;
}): { readonly ok: false; readonly error: FailureDetail };

export declare function createCheckRunIR(check: CheckRunIR): CheckRunIR;
export declare function createReviewThreadIR(
  thread: ReviewThreadIR,
): ReviewThreadIR;
export declare function createPrSnapshotIR(
  snapshot: PrSnapshotIR,
): PrSnapshotIR;

export declare const OWNER_GATE_NAMES: ReadonlySet<string>;
export declare class BoundaryParseError extends Error {
  constructor(message: string);
}
export declare function normalizeCheckState(
  rawStatus: unknown,
  rawConclusion: unknown,
): CheckState;
export declare function parseReviewDecision(raw: unknown): ReviewDecision;
export declare function parseGitHubPrSnapshot(raw: unknown): PrSnapshotIR;

export declare function evaluatePrReadiness(pr: PrSnapshotIR): PrVerdict;
export declare function evaluateStackFrontier(
  stack: readonly PrSnapshotIR[],
): StackFrontierVerdict;

export declare class SoundnessViolationError extends Error {
  readonly invariant: string;
  readonly exitCode: number;
  constructor(invariant: string, message: string);
}
export declare function assertSoundPrVerdict(
  snapshot: PrSnapshotIR,
  verdict: PrVerdict,
): PrVerdict;
export declare function assertSoundStageReport(
  report: StageReport,
  options?: { readonly requireRunProvenErrors?: boolean },
): StageReport;

export declare function runPipeline(params: {
  readonly handler: StageHandler;
  readonly middlewares?: readonly StageMiddleware[];
  readonly ctx: StageContext;
  readonly requireRunProvenErrors?: boolean;
}): Promise<Result<StageReport>>;

export declare class SecurityGuardError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}
export declare function protectGitMounts(
  workspaceDir: string,
): readonly string[];
export declare function collectReadOnlyMounts(
  policy: SandboxPolicy,
): readonly string[];
export declare function buildSandboxCommand(
  policy: SandboxPolicy,
  command: string,
  args: readonly string[],
  options?: {
    readonly hasBwrap?: () => boolean;
    readonly bwrapBinary?: string;
  },
): {
  readonly command: string;
  readonly args: readonly string[];
  readonly readOnlyMounts: readonly string[];
};
export declare function assertSafeSyncOutPath(
  rootDir: string,
  relativePath: string,
): string;
export declare function assertNoOwnedConfigKeys(
  candidate: Record<string, unknown>,
  ownedKeys?: readonly string[],
): void;
export declare function scrubCredentials(
  text: string,
  secretValues?: readonly string[],
): string;

export declare function classifyStreamError(
  message: string,
  status?: number,
): {
  readonly code: FailureClass;
  readonly retryable: boolean;
  readonly handoffReason?: "credit-stop" | "limit-stop" | "auth";
};
export declare function parseAgentStream(ndjsonText: string): {
  readonly usage: AgentUsage;
  readonly turnsUsed: number;
  readonly streamError: {
    readonly message: string;
    readonly status?: number;
    readonly code: FailureClass;
    readonly retryable: boolean;
    readonly handoffReason?: "credit-stop" | "limit-stop" | "auth";
  } | null;
  readonly structuredOutput: unknown;
};

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stdinText: string;
  },
) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

export declare const SUPPORTED_PROVIDERS: readonly ["claude", "custom-command"];
export declare function buildClaudeArgs(
  request: AgentInvocation,
): readonly string[];
export declare function createClaudeAdapter(options?: {
  readonly binary?: string;
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function createCustomCommandAdapter(options: {
  readonly command: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function resolveAgentAdapter(spec: {
  readonly providerId: "claude" | "custom-command";
  readonly binary?: string;
  readonly command?: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;

export declare const GITHUB_PR_FILES_CAP: 3000;
export declare const GITHUB_PR_COMMITS_REST_CAP: 250;
export declare function parseNextLink(
  linkHeader: string | null | undefined,
): string | null;
export declare function paginatePullFiles(options: {
  readonly fetchPage: (params: {
    readonly page: number;
    readonly perPage: number;
    readonly nextUrl: string | null;
  }) => Promise<PullFilesPageResult>;
  readonly perPage?: number;
  readonly maxFiles?: number;
  readonly expectedTotalFiles?: number;
}): Promise<PaginatedPullFiles>;
export declare function paginatePullCommits(options: {
  readonly fetchPage?: (params: {
    readonly page: number;
    readonly perPage: number;
    readonly nextUrl: string | null;
  }) => Promise<PullCommitsPageResult>;
  readonly fetchCursorPage?: (
    afterCursor: string | null,
  ) => Promise<PullCommitsCursorResult>;
  readonly perPage?: number;
  readonly restCap?: number;
  readonly expectedTotalCommits?: number;
}): Promise<PaginatedPullCommits>;

export declare const DEFAULT_MAX_RETRIES: 3;
export declare const DEFAULT_BASE_DELAY_MS: 1000;
export declare const DEFAULT_MAX_RETRY_DELAY_MS: 60000;
export declare function isRetryableResponse(
  status: number | undefined,
  headers?: Readonly<Record<string, string | undefined>>,
): boolean;
export declare function parseRateLimitDelayMs(
  headers: Readonly<Record<string, string | undefined>> | undefined,
  options: {
    readonly attempt: number;
    readonly nowMs?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
  },
): RateLimitDelay;
export declare function withBoundedRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options?: {
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<Result<RetrySuccess<T>>>;

export declare const DEFAULT_CONWIP_LOW_WATER: 10;
export declare const DEFAULT_CONWIP_HIGH_WATER: 25;
export declare const DEFAULT_CONWIP_BYPASS_LABELS: readonly string[];
export declare const DEFAULT_FINDINGS_BUFFER_THRESHOLD: 3;
export declare function isConwipBypassEligible(
  item: Pick<
    ConwipBypassItem,
    "labels" | "isHumanAuthored" | "isMainRed" | "isChangelog"
  >,
  configuredBypassLabels?: readonly string[],
): boolean;
export declare function evaluateConwipReplenishment(params: {
  readonly readyCount: number;
  readonly lowWater?: number;
  readonly highWater?: number;
  readonly enabled?: boolean;
  readonly bypassLabels?: readonly string[];
  readonly pendingBypassCandidates?: readonly ConwipBypassItem[];
}): ConwipReplenishmentPlan;
export declare function parseScopeKnowledgeBase(
  files: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
  scopeMemoryPaths?: readonly string[],
): readonly ScopeExclusionEntry[];
export declare function matchOutOfScopeProposal(
  candidate: {
    readonly ruleId?: string;
    readonly path?: string;
    readonly title?: string;
    readonly message?: string;
  },
  entries: readonly ScopeExclusionEntry[],
): {
  readonly excluded: boolean;
  readonly matchedEntry?: ScopeExclusionEntry;
  readonly reason?: string;
};
export declare function aggregateBufferedFindings(params: {
  readonly findings: readonly BufferedFindingInput[];
  readonly threshold?: number;
  readonly scopeEntries?: readonly ScopeExclusionEntry[];
}): FindingsAggregationResult;

export declare function allocateWipSlots(params: {
  readonly candidates: readonly WipCandidateIssue[];
  readonly activeWork: readonly ActiveWipItem[];
  readonly maxConcurrent?: number;
  readonly conwip?: {
    readonly enabled?: boolean;
    readonly lowWater: number;
    readonly highWater: number;
    readonly bypassLabels: readonly string[];
  };
}): WipAllocationResult;

export declare function scoreMergeRisk(params: {
  readonly files: readonly Pick<
    PullFileIR,
    "filename" | "additions" | "deletions" | "changes"
  >[];
  readonly commitsCount?: number;
  readonly filesTruncated?: boolean;
  readonly commitsTruncated?: boolean;
  readonly escalateOn?: readonly string[];
}): MergeRiskAssessment;
export declare function shouldSkipSpecVerify(params: {
  readonly files: readonly Pick<PullFileIR, "filename">[];
  readonly skipPaths?: readonly string[];
  readonly filesTruncated?: boolean;
}): SpecVerifySkipDecision;

export declare const PROTECTED_TRIAGE_DOMAINS: readonly ProtectedTriageDomain[];
export declare function detectProtectedDomains(
  thread: Pick<BotReviewThreadInput, "body" | "path" | "category">,
): readonly ProtectedTriageDomain[];
export declare function assertSoundBotTriage(
  decision: BotThreadTriageDecision,
): BotThreadTriageDecision;
export declare function classifyBotThread(
  thread: BotReviewThreadInput,
): BotThreadTriageDecision;
export declare function triageBotThreads(
  threads: readonly BotReviewThreadInput[],
): BotTriageSummary;

export declare const MERGE_HOLD_LABELS: readonly string[];
export declare const AUTO_MERGE_QUERY: string;
export declare const DEQUEUE_PULL_REQUEST_MUTATION: string;
export declare const DISABLE_AUTO_MERGE_MUTATION: string;
export declare const ENABLE_AUTO_MERGE_MUTATION: string;
export declare const ENQUEUE_PULL_REQUEST_MUTATION: string;
export declare const MERGE_PULL_REQUEST_MUTATION: string;
export declare function buildDequeuePullRequestMutation(params: {
  readonly pullRequestId: string;
}): AutoMergeMutationSpec;
export declare function buildDisableAutoMergeMutation(params: {
  readonly pullRequestId: string;
}): AutoMergeMutationSpec;
export declare function buildEnableAutoMergeMutation(params: {
  readonly pullRequestId: string;
  readonly expectedHeadOid: string;
}): AutoMergeMutationSpec;
export declare function buildEnqueuePullRequestMutation(params: {
  readonly pullRequestId: string;
  readonly expectedHeadOid: string;
}): AutoMergeMutationSpec;
export declare function buildMergePullRequestMutation(params: {
  readonly pullRequestId: string;
  readonly expectedHeadOid: string;
}): AutoMergeMutationSpec;
export declare function normalizeAutoMergePrNode(
  node: Record<string, unknown> | null | undefined,
): AutoMergePrInput | null;
export declare function evaluateAutoMergeEligibility(params: {
  readonly mergeEnabled: boolean;
  readonly pipelineOutcome: string;
  readonly verifyHold: boolean;
  readonly headSha: string;
  readonly pr?: AutoMergePrInput | null;
  readonly pullRequest?: Record<string, unknown> | null;
}): AutoMergeEligibilityResult;
