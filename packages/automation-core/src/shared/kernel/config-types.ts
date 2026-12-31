import type {
  CodeqlChecksConfig,
  CodeqlLanguage,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  PrContractTitleMode,
  RunChecksConfig,
  StaticAnalysisChecksConfig,
  StaticAnalysisExclusion,
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
  StringOrStringArray,
} from "./checks-config-types.ts";
import type {
  AllowedEffect,
  AuthMode,
  EffortLevel,
  HarnessId,
  ModelLevel,
  ProviderId,
  SecretProvider,
  WorkType,
} from "./domain-values.ts";

export type {
  CodeqlChecksConfig,
  CodeqlLanguage,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  PrContractTitleMode,
  RunChecksConfig,
  StaticAnalysisChecksConfig,
  StaticAnalysisExclusion,
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
  StringOrStringArray,
};

export type PipelineExecutionMode = "parallel" | "sync";
export type SimplifyTrigger = "pre-review" | "post-merge-count" | "post-merge-interval";
export type SimplifyCadenceKind = "commit-count" | "merge-count" | "interval-hours";
export type TelemetrySink = "step-summary" | "jsonl-artifact" | "otlp-http";

export interface McpServerConfig {
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse";
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly envSecretRefs?: readonly string[] | undefined;
  readonly allowedStages?: readonly string[] | undefined;
}

export interface CustomCheckConfig {
  readonly id: string;
  readonly command: string;
  readonly mode?: "advisory" | "enforcing" | undefined;
  readonly paths?: readonly string[] | undefined;
}

export interface StatefulVerificationConfig {
  readonly command: string;
  readonly mode: "tui" | "web" | "api";
  readonly seedFlag?: string | undefined;
}

export interface MutationPartitionRule {
  readonly name?: string | undefined;
  readonly paths: readonly string[];
  readonly excludePaths?: readonly string[] | undefined;
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly maxMutants?: number | undefined;
}

export interface MutationTestingConfig {
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly mutateGlobs?: readonly string[] | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly partitionRules?: readonly MutationPartitionRule[] | undefined;
  readonly maxMutants?: number | undefined;
  readonly maxMutantsPerPartition?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ArchitectureScanningConfig {
  readonly maxOpenIssues?: number | undefined;
  readonly maxProposalsPerRun?: number | undefined;
  readonly cadenceDays?: number | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly telemetrySummaryEnabled?: boolean | undefined;
  readonly telemetrySummaryPath?: string | undefined;
  readonly sealPublicKey?: string | undefined;
}

export interface ChecksConfig {
  readonly languages: readonly string[];
  readonly tools: readonly string[];
  readonly staticAnalysis?: StaticAnalysisChecksConfig | undefined;
  readonly runChecks?: RunChecksConfig | undefined;
  readonly codeql?: CodeqlChecksConfig | undefined;
  readonly prContract?: PrContractChecksConfig | undefined;
  readonly affectedTestCommand?: string | undefined;
  readonly prePrCommand?: string | undefined;
  readonly mutation?: MutationTestingConfig | undefined;
  readonly mutationTesting?: MutationTestingConfig | undefined;
  readonly customChecks: readonly CustomCheckConfig[];
  readonly statefulVerification?: StatefulVerificationConfig | undefined;
}

export interface SecretsConfig {
  readonly provider: SecretProvider;
  readonly credentialModes: Readonly<Record<string, AuthMode>>;
  readonly command?: readonly string[] | undefined;
  readonly envMapping: Readonly<Record<string, string>>;
}

export interface WorkTrackingConfig {
  readonly provider: "github-issues" | "linear" | "jira" | "azure-devops" | "custom";
  readonly statusField: string;
  readonly project?: string | undefined;
}

export interface ComputeConfig {
  readonly agentRunner: string;
  readonly controlRunner: string;
  readonly tokenBrokerRunner: string;
  readonly harnessRunners: Readonly<Record<string, string>>;
}

export interface SetupConfig {
  readonly preSandboxCommand?: string | undefined;
  readonly installPlaywright: boolean;
}

export type IncrementalFollowUpMode = "full" | "delta-focused" | "blocking-only";

export interface StageIncrementalConfig {
  readonly enabled: boolean;
  readonly partitionCache: boolean;
  readonly carryForwardSecurityOnNonSensitiveDelta: boolean;
  readonly allowTestOnlyDelta: boolean;
  readonly followUpMode: IncrementalFollowUpMode;
  readonly convergeAfterRound: number;
}

export type SemanticClassifierMode = "off" | "advisory" | "enforcing";

export interface SemanticClassifierConfig {
  readonly enabled: boolean;
  readonly mode: SemanticClassifierMode;
  readonly confidenceThreshold: number;
  readonly allowScopeDeltaCarryForward: boolean;
}

export interface PolicyCascadeConfig {
  readonly enabled: boolean;
  readonly orgDefaultsPath: string;
  readonly repoPolicyPath: string;
  readonly fallbackThreatModelPath: string;
  readonly nestedFilename: string;
  readonly failClosedOnSelfEdit: boolean;
  readonly breakGlassLabels: readonly string[];
}

export type CommentPolicyPosture = "explanatory" | "necessary" | "none";
export type CommentPolicyLintMode = "off" | "report" | "block";
export type CommentPolicyDocScope = "all" | "public" | "none";

export interface SourceControlConventionsConfig {
  readonly subjectPattern?: string | undefined;
  readonly prTitlePattern?: string | undefined;
  readonly worktreeRegenerableFolders?: readonly string[] | undefined;
  readonly contentScanExempt?: readonly string[] | undefined;
  readonly workspaceEnvironmentDown?: boolean | undefined;
}

export interface CommentPolicyConventionsConfig {
  readonly posture?: CommentPolicyPosture | undefined;
  readonly lint?: CommentPolicyLintMode | undefined;
  readonly keepList?: string | undefined;
  readonly classCMaxLines?: number | undefined;
  readonly docScope?: CommentPolicyDocScope | undefined;
  readonly allow?: readonly string[] | undefined;
  readonly exclude?: readonly string[] | undefined;
  readonly keepOpening?: readonly string[] | undefined;
}

export interface ConventionsConfig {
  readonly home?: string | undefined;
  readonly standardsRepository?: string | undefined;
  readonly sourceControl?: SourceControlConventionsConfig | undefined;
  readonly commentPolicy?: CommentPolicyConventionsConfig | undefined;
  readonly ecosystems?: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
}

export interface StageProfileConfig {
  readonly workType?: WorkType | undefined;
  readonly capabilityTier?: ModelLevel | undefined;
  readonly workload?: string | undefined;
}

type StageMode = "off" | "advisory" | "enforcing" | "deterministic" | "tiered" | "llm";

export interface StageExecutionConfig extends MutationTestingConfig, ArchitectureScanningConfig {
  readonly enabled?: boolean | undefined;
  readonly harness?: HarnessId | undefined;
  readonly provider?: ProviderId | string | undefined;
  readonly profile?: StageProfileConfig | undefined;
  readonly command?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly effort?: EffortLevel | undefined;
  readonly escalationEffort?: EffortLevel | undefined;
  readonly maxTurns?: number | undefined;
  readonly timeoutMinutes?: number | undefined;
  readonly prompt?: string | undefined;
  readonly schema?: string | undefined;
  readonly mode?: StageMode | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly skipPaths?: readonly string[] | undefined;
  readonly incremental?: StageIncrementalConfig | undefined;
  readonly semanticClassifier?: SemanticClassifierConfig | undefined;
  readonly activeAuthorCooldownMinutes?: number | undefined;
  readonly prePushSimplify?: boolean | undefined;
}

export interface ClaudeCodeSettings {
  readonly maxSubagents?: number | undefined;
}

export interface HarnessSettings {
  readonly "claude-code"?: ClaudeCodeSettings | undefined;
}

export interface ExecutionConfig {
  readonly defaultHarness: HarnessId;
  readonly harnesses: readonly HarnessId[];
  readonly harnessSettings: HarnessSettings;
  readonly mcpServers: readonly McpServerConfig[];
  readonly stages: Readonly<Record<string, StageExecutionConfig>>;
}

export interface StagePolicyEntry extends MutationTestingConfig, ArchitectureScanningConfig {
  readonly enabled: boolean;
  readonly mode?: StageMode | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly skipPaths?: readonly string[] | undefined;
  readonly incremental?: StageIncrementalConfig | undefined;
  readonly semanticClassifier?: SemanticClassifierConfig | undefined;
  readonly activeAuthorCooldownMinutes?: number | undefined;
}

export interface CapabilityActivityPolicy {
  readonly enabled?: boolean | undefined;
  readonly effect: AllowedEffect;
}

export interface CapabilityGrantPolicy {
  readonly enabled?: boolean | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly activities?: Readonly<Record<string, CapabilityActivityPolicy>> | undefined;
  readonly allowedPrefetchHosts?: readonly string[] | undefined;
  readonly allowVerifyShell?: boolean | undefined;
}

export interface WorkAdmissionConfig {
  readonly enabled: boolean;
  readonly lowWater: number;
  readonly highWater: number;
  readonly bypassTags: readonly string[];
  readonly scopeMemoryPaths: readonly string[];
}

export interface InvestigationConfig {
  readonly enabled: boolean;
  readonly branchPrefix: string;
}

export interface DiscoveryConfig {
  readonly crossRepoRead: boolean;
}

export interface GardeningConfig {
  readonly enabled: boolean;
  readonly maxOpenPrs?: number | undefined;
  readonly excludePaths: readonly string[];
}

export interface EvidenceConfig {
  /** Days that the recordings of a pull request are kept. */
  readonly retentionDays: number;
}

export interface ImplementationConfig {
  readonly inlineRefine: { readonly enabled: boolean };
}

export interface SimplificationConfig {
  readonly cadence: { readonly kind: SimplifyCadenceKind; readonly threshold: number };
  readonly trigger: SimplifyTrigger;
  readonly everyMerges: number;
  readonly intervalHours: number;
}

export interface HarnessProblemIssuesConfig {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly windowDays: number;
}

export interface TelemetryConfig {
  readonly otel: boolean;
  readonly stepSummary: boolean;
  readonly sink: TelemetrySink;
  readonly harnessProblemIssues: HarnessProblemIssuesConfig;
}

export interface DependabotConfig {
  readonly autoTierEnabled: boolean;
  readonly reviewOnlyDependencies: readonly string[];
  readonly protectedPathPrefixes: readonly string[];
}

export interface ReviewersConfig {
  readonly trustedBots: readonly string[];
}

export interface ResolvedAutomationConfig {
  readonly schemaVersion: 1;
  readonly policy: { readonly path: string };
  readonly secrets: SecretsConfig;
  readonly workTracking: WorkTrackingConfig;
  readonly compute: ComputeConfig;
  readonly setup: SetupConfig;
  readonly checks: ChecksConfig;
  readonly execution: ExecutionConfig;
  readonly stages: Readonly<Record<string, StagePolicyEntry>>;
  readonly pipeline: {
    readonly executionMode: PipelineExecutionMode;
    readonly stageOrder: readonly string[];
  };
  readonly capabilities: Readonly<Record<string, CapabilityGrantPolicy>>;
  readonly workAdmission: WorkAdmissionConfig;
  readonly investigation: InvestigationConfig;
  readonly discovery: DiscoveryConfig;
  readonly gardening?: GardeningConfig | undefined;
  readonly implementation: ImplementationConfig;
  readonly evidence: EvidenceConfig;
  readonly simplification: SimplificationConfig;
  readonly telemetry: TelemetryConfig;
  readonly dependabot: DependabotConfig;
  readonly reviewers: ReviewersConfig;
  readonly policyCascade?: PolicyCascadeConfig | undefined;
  readonly conventions?: ConventionsConfig | undefined;
  readonly extensions: Readonly<Record<string, unknown>>;
}
