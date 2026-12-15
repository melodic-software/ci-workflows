export type FailureClass =
  | "rate-limit"
  | "credit-stop"
  | "auth"
  | "timeout"
  | "max-turns"
  | "credential-stop"
  | "policy-denied"
  | "infra"
  | "other";

export interface FailureDetail {
  readonly code: FailureClass;
  readonly message: string;
  readonly retryable: boolean;
}

export type Result<T, E = FailureDetail> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type EffectKind =
  | "read"
  | "mutate-issue"
  | "mutate-branch"
  | "publish-pr"
  | "merge";

export type RejectionCode =
  | "undefined-lane"
  | "undefined-activity"
  | "slot-disabled"
  | "forbidden-by-lane";

export type PermissionLevel = "read" | "write";

export interface BrokerGrant {
  readonly contents: PermissionLevel;
  readonly "pull-requests": PermissionLevel;
  readonly issues: PermissionLevel;
  readonly actions?: "read";
  readonly "actions-variables"?: "write";
}

export interface ResolvedGrant {
  readonly effect: EffectKind;
  readonly grant: BrokerGrant;
}

export type CheckKind = "check" | "code-review-gate";

export type CheckState =
  | "SUCCESS"
  | "SKIPPED"
  | "NEUTRAL"
  | "PENDING"
  | "FAILURE";

export interface CheckRunIR {
  readonly name: string;
  readonly kind: CheckKind;
  readonly state: CheckState;
  readonly url?: string;
}

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type ReviewDecision =
  | "APPROVED"
  | "REVIEW_REQUIRED"
  | "CHANGES_REQUESTED"
  | null;

export interface ReviewThreadIR {
  readonly id: string;
  readonly resolved: boolean;
  readonly outdated: boolean;
  readonly path?: string;
}

export interface PrSnapshotIR {
  readonly number: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly mergeable: MergeableState;
  readonly reviewDecision: ReviewDecision;
  readonly checks: readonly CheckRunIR[];
  readonly unresolvedThreads: readonly ReviewThreadIR[];
  readonly hadPreviousPassingCi: boolean;
  readonly ownerGatePending: boolean;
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

export interface SandboxPolicy {
  readonly workspaceDir: string;
  readonly allowNetworkHosts: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly mode?: "bwrap" | "external";
}

export interface ScopedCredential {
  readonly envVar: string;
  readonly secretName: string;
  readonly value: string;
}

export interface AgentInvocation {
  readonly promptPath: string;
  readonly jsonSchemaPath?: string;
  readonly workingDir: string;
  readonly model: string;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly maxTurns: number;
  readonly tools?: readonly string[];
  readonly allowedTools: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly permissionMode?: string;
  readonly sandbox: SandboxPolicy;
  readonly traceparent: string;
  readonly credential: ScopedCredential;
}

export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly contextWindowTokens: number | null;
}

export interface AgentOutcome {
  readonly structuredOutputPath?: string;
  readonly transcriptPath: string;
  readonly executionFilePath?: string;
  readonly executionFileClean?: boolean;
  readonly logFile?: string;
  readonly otelFile?: string;
  readonly sealedTranscriptPath?: string;
  readonly sealedOtelPath?: string;
  readonly modelsUsed?: readonly string[];
  readonly resetsAt?: string | null;
  readonly durationMs?: number | null;
  readonly costUsd?: number | null;
  readonly usage: AgentUsage;
  readonly turnsUsed: number;
  readonly handoffReason?: "credit-stop" | "limit-stop" | "auth";
}

export type ProcessRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stdinText: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}>;

export type AgentProviderId = "claude" | "codex" | "gemini" | "custom-command";

export type CapabilityTier = "fast" | "strong" | "frontier";

export type ProviderTierModels = Readonly<Record<CapabilityTier, string>>;

export interface ProviderTierRouting {
  readonly tierModels: ProviderTierModels;
  readonly dispatchTierModels: ProviderTierModels;
  readonly supportsEffortFlag: boolean;
}

export type CheckTool =
  | "shfmt"
  | "typos"
  | "ruff"
  | "shellcheck"
  | "zip"
  | "markdownlint-cli2"
  | "pyright"
  | "pytest";

export type PipelineExecutionMode = "parallel" | "sync";

export type SimplifyTrigger =
  | "pre-review"
  | "post-merge-count"
  | "post-merge-interval";

export interface AgentAdapter {
  readonly providerId: AgentProviderId;
  prepareSandbox(policy: SandboxPolicy): Promise<Result<void>>;
  invoke(request: AgentInvocation): Promise<Result<AgentOutcome>>;
}

export interface StageReport {
  readonly stageId: string;
  readonly status: "pass" | "fail" | "skip" | "hold";
  readonly summary: string;
  readonly metrics?: Readonly<Record<string, number | string | boolean>>;
  readonly findings?: readonly {
    readonly severity: "info" | "warning" | "error";
    readonly message: string;
    readonly proofCommand?: string;
  }[];
}

export interface StageContext {
  readonly repo: {
    readonly owner: string;
    readonly name: string;
    readonly id: string;
  };
  readonly subject: {
    readonly kind: "issue" | "pr" | "repo";
    readonly number?: number;
    readonly headSha?: string;
  };
  readonly traceparent: string;
  readonly config: ResolvedFactoryConfig;
}

export type StageNext = () => Promise<Result<StageReport>>;
export type StageMiddleware = (
  ctx: StageContext,
  next: StageNext,
) => Promise<Result<StageReport>>;

export interface StageHandler {
  readonly stageId: string;
  readonly requiredEffect: EffectKind;
  execute(ctx: StageContext): Promise<Result<StageReport>>;
}

export interface ResolvedFactoryConfig {
  readonly schemaVersion: 1;
  readonly runner: {
    readonly default: string;
    readonly privateMicroMint: string;
  };
  readonly checks: {
    readonly languages: readonly string[];
    readonly tools: readonly CheckTool[];
    readonly affectedTestCommand?: string;
    readonly ratchets: {
      readonly maxInlineRunLines: number;
      readonly maxInlineScriptLines: number;
      readonly maxParams: number;
      readonly bidiUnicode: "off" | "warn" | "error";
      readonly noDeepParentTraversal: "off" | "warn" | "error";
      readonly cantFailTests: "off" | "warn" | "error";
      readonly mutationMinKillRatePct: number;
      readonly contextBudgetsKb: Readonly<Record<string, number>>;
    };
  };
  readonly stages: Readonly<Record<string, { readonly enabled: boolean }>>;
  readonly routing: {
    readonly defaultAdapter: AgentProviderId;
    readonly stages: Readonly<Record<string, StageRoutingConfig>>;
  };
  readonly pipeline: {
    readonly executionMode: PipelineExecutionMode;
    readonly stageOrder: readonly string[];
  };
  readonly lanes: Readonly<Record<string, LaneGrantPolicyConfig>>;
  readonly conveyor: {
    readonly conwip: {
      readonly enabled: boolean;
      readonly lowWater: number;
      readonly highWater: number;
      readonly bypassLabels: readonly string[];
      readonly findingsBufferThreshold: number;
      readonly scopeMemoryPaths: readonly string[];
    };
    readonly dossier: {
      readonly enabled: boolean;
      readonly branchPrefix: string;
    };
    readonly postMergeSimplifyEvery: number;
    readonly simplify: {
      readonly trigger: SimplifyTrigger;
      readonly everyMerges: number;
      readonly intervalHours: number;
    };
  };
  readonly telemetry: {
    readonly otel: boolean;
    readonly stepSummary: boolean;
    readonly sink: "step-summary" | "jsonl-artifact" | "otlp-http";
  };
  readonly dependabot: {
    readonly autoTierEnabled: boolean;
    readonly reviewOnlyDependencies: readonly string[];
    readonly protectedPathPrefixes: readonly string[];
  };
  readonly reviewers: {
    readonly trustedBots: readonly string[];
  };
}

export interface StageRoutingConfig {
  readonly enabled?: boolean;
  readonly adapter?: AgentProviderId;
  readonly command?: readonly string[];
  readonly model?: string;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly maxTurns?: number;
  readonly prompt?: string;
  readonly mode?: "deterministic" | "tiered" | "llm" | "advisory" | "enforcing";
  readonly escalateOn?: readonly string[];
  readonly skipPaths?: readonly string[];
  readonly prePushSimplify?: boolean;
}

export interface LaneActivityPolicyConfig {
  readonly enabled?: boolean;
  readonly effect: EffectKind;
  readonly grant?: BrokerGrant;
}

export interface LaneGrantPolicyConfig {
  readonly enabled?: boolean;
  readonly allowedEffects?: readonly EffectKind[];
  readonly activities?: Readonly<Record<string, LaneActivityPolicyConfig>>;
}
