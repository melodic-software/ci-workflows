/**
 * Pure TypeScript configuration IR contracts for `automation.json` (`schemas/v1/automation.schema.json`).
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

import type {
  CodeqlChecksConfig,
  CodeqlLanguage,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  RunChecksConfig,
  StaticAnalysisChecksConfig,
  StaticAnalysisToolConfig,
  StringOrStringArray,
} from "./checks-config-types.ts";
import type {
  AllowedEffect,
  AuthMode,
  CapabilityTier,
  EffortLevel,
  HarnessId,
  ProviderId,
  SecretProvider,
  WorkType,
} from "./domain-values.ts";

import type {
  ChecksRatchetsConfig,
  ExactContextBudget,
  RatchetMode,
  StaticAnalysisMode,
} from "./ratchet-types.ts";

export type {
  ChecksRatchetsConfig,
  CodeqlChecksConfig,
  CodeqlLanguage,
  ExactContextBudget,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
  RatchetMode,
  RunChecksConfig,
  StaticAnalysisChecksConfig,
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
  StringOrStringArray,
};

export type PipelineExecutionMode = "parallel" | "sync";
export type SimplifyTrigger =
  "pre-review" | "post-merge-count" | "post-merge-interval";
export type SimplifyCadenceKind =
  "commit-count" | "merge-count" | "interval-hours";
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
  readonly mutation?: MutationTestingConfig | undefined;
  readonly mutationTesting?: MutationTestingConfig | undefined;
  readonly ratchets: ChecksRatchetsConfig;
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
  readonly provider:
    | "github-issues"
    | "linear"
    | "jira"
    | "azure-devops"
    | "custom";
  readonly statusField: string;
  readonly project?: string | undefined;
}

export interface ComputeConfig {
  readonly agentRunner: string;
  readonly controlRunner: string;
  readonly tokenBrokerRunner: string;
  readonly harnessRunners: Readonly<Record<string, string>>;
}

export type IncrementalFollowUpMode =
  "full" | "delta-focused" | "blocking-only";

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

export interface StageProfileConfig {
  readonly workType?: WorkType | undefined;
  readonly capabilityTier?: CapabilityTier | undefined;
  readonly workload?: string | undefined;
}

export interface StageExecutionConfig {
  readonly enabled?: boolean | undefined;
  readonly harness?: HarnessId | undefined;
  readonly provider?: ProviderId | string | undefined;
  readonly profile?: StageProfileConfig | undefined;
  readonly command?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly effort?: EffortLevel | undefined;
  readonly escalationEffort?: EffortLevel | undefined;
  readonly maxTurns?: number | undefined;
  readonly prompt?: string | undefined;
  readonly schema?: string | undefined;
  readonly mode?:
    | "off"
    | "advisory"
    | "enforcing"
    | "deterministic"
    | "tiered"
    | "llm"
    | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly skipPaths?: readonly string[] | undefined;
  readonly incremental?: StageIncrementalConfig | undefined;
  readonly semanticClassifier?: SemanticClassifierConfig | undefined;
  readonly prePushSimplify?: boolean | undefined;
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly mutateGlobs?: readonly string[] | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly partitionRules?: readonly MutationPartitionRule[] | undefined;
  readonly maxMutants?: number | undefined;
  readonly maxMutantsPerPartition?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOpenIssues?: number | undefined;
  readonly maxProposalsPerRun?: number | undefined;
  readonly cadenceDays?: number | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly telemetrySummaryEnabled?: boolean | undefined;
  readonly telemetrySummaryPath?: string | undefined;
  readonly sealPublicKey?: string | undefined;
}

export interface ExecutionConfig {
  readonly catalogRef: string;
  readonly blockedCapabilityTiers: readonly CapabilityTier[];
  readonly defaultHarness: HarnessId;
  readonly harnesses: readonly HarnessId[];
  readonly mcpServers: readonly McpServerConfig[];
  readonly stages: Readonly<Record<string, StageExecutionConfig>>;
  readonly promptOverrides: Readonly<Record<string, string>>;
}

export interface StagePolicyEntry {
  readonly enabled: boolean;
  readonly mode?:
    | "off"
    | "advisory"
    | "enforcing"
    | "deterministic"
    | "tiered"
    | "llm"
    | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly skipPaths?: readonly string[] | undefined;
  readonly incremental?: StageIncrementalConfig | undefined;
  readonly semanticClassifier?: SemanticClassifierConfig | undefined;
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly mutateGlobs?: readonly string[] | undefined;
  readonly excludePaths?: readonly string[] | undefined;
  readonly partitionRules?: readonly MutationPartitionRule[] | undefined;
  readonly maxMutants?: number | undefined;
  readonly maxMutantsPerPartition?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOpenIssues?: number | undefined;
  readonly maxProposalsPerRun?: number | undefined;
  readonly cadenceDays?: number | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly telemetrySummaryEnabled?: boolean | undefined;
  readonly telemetrySummaryPath?: string | undefined;
  readonly sealPublicKey?: string | undefined;
}

export interface CapabilityActivityPolicy {
  readonly enabled?: boolean | undefined;
  readonly effect: AllowedEffect;
}

export interface CapabilityGrantPolicy {
  readonly enabled?: boolean | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly activities?:
    | Readonly<Record<string, CapabilityActivityPolicy>>
    | undefined;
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

export interface ImplementationConfig {
  readonly inlineRefine: {
    readonly enabled: boolean;
  };
}

export interface SimplificationConfig {
  readonly cadence: {
    readonly kind: SimplifyCadenceKind;
    readonly threshold: number;
  };
  readonly trigger: SimplifyTrigger;
  readonly everyMerges: number;
  readonly intervalHours: number;
}

export interface TelemetryConfig {
  readonly otel: boolean;
  readonly stepSummary: boolean;
  readonly sink: TelemetrySink;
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
  readonly implementation: ImplementationConfig;
  readonly simplification: SimplificationConfig;
  readonly telemetry: TelemetryConfig;
  readonly dependabot: DependabotConfig;
  readonly reviewers: ReviewersConfig;
  readonly policyCascade?: PolicyCascadeConfig | undefined;
  readonly extensions: Readonly<Record<string, unknown>>;
}
