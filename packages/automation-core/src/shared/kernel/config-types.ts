/**
 * Pure TypeScript configuration IR contracts for `automation.json` (`schemas/v1/automation.schema.json`).
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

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

export type PipelineExecutionMode = "parallel" | "sync";
export type RatchetMode = "off" | "warn" | "error";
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

export interface ChecksRatchetsConfig {
  readonly mode?: StaticAnalysisMode | undefined;
  readonly maxInlineRunLines: number;
  readonly maxInlineScriptLines: number;
  readonly maxParams: number;
  readonly bidiUnicode: RatchetMode;
  readonly bidiUnicodeExclude: readonly string[];
  readonly noDeepParentTraversal: RatchetMode;
  readonly cantFailTests: RatchetMode;
  readonly banEnvScripts?: RatchetMode;
  readonly maxIfOperators?: number;
  readonly banIfFormatPacking?: RatchetMode;
  readonly maxWorkflowInputs?: number;
  readonly maxWorkflowInputsByFile?: Readonly<Record<string, number>>;
  readonly maxActionInputs?: number;
  readonly zeroWorkflowComments?: RatchetMode;
  readonly maxWorkflowLines?: number;
  readonly requireJobTimeout?: RatchetMode;
  readonly requireShaPins?: RatchetMode;
  readonly requireShaPinsStrict?: boolean;
  readonly banLegacyGithubJs?: RatchetMode;
  readonly contextBudgetsKb: Readonly<Record<string, number>>;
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

export type StaticAnalysisMode = "auto" | "enforcing" | "advisory";

export interface StaticAnalysisToolConfig {
  readonly enabled?: boolean | undefined;
  readonly mode?: StaticAnalysisMode | undefined;
  readonly includePlugins?: boolean | undefined;
}

export interface StaticAnalysisChecksConfig {
  readonly mode?: StaticAnalysisMode | undefined;
  readonly tools?:
    | Readonly<Record<string, StaticAnalysisToolConfig>>
    | undefined;
}

export type StringOrStringArray = string | readonly string[];

export interface RunChecksConfig {
  readonly typos?: boolean | undefined;
  readonly gitleaks?: boolean | undefined;
  readonly editorconfig?: boolean | undefined;
  readonly markdown?: boolean | undefined;
  readonly markdownGlobs?: StringOrStringArray | undefined;
  readonly markdownExtraGlobs?: StringOrStringArray | undefined;
  readonly shellcheck?: boolean | undefined;
  readonly shellGlobs?: StringOrStringArray | undefined;
  readonly shellExtraExcludeCodes?: string | undefined;
  readonly actionlint?: boolean | undefined;
  readonly yamlfmt?: boolean | undefined;
  readonly execBit?: boolean | undefined;
  readonly machineSpecificPaths?: boolean | undefined;
  readonly machineSpecificPathsExclude?: string | undefined;
  readonly eolRenormalize?: boolean | undefined;
  readonly commentHygiene?: boolean | undefined;
  readonly commentHygieneExclude?: string | undefined;
  readonly commentLint?: boolean | undefined;
  readonly lycheeOffline?: boolean | undefined;
  readonly lycheeOfflineExclude?: string | undefined;
  readonly checkJsonschema?: boolean | undefined;
  readonly checkJsonschemaFiles?: string | undefined;
  readonly checkJsonschemaBuiltinSchema?: string | undefined;
  readonly maxFileLines?: boolean | undefined;
  readonly maxFileLinesMode?: StaticAnalysisMode | undefined;
  readonly maxFileLinesStrictRatchet?: boolean | undefined;
  readonly policyRatchets?: boolean | undefined;
  readonly policyRatchetsMode?: StaticAnalysisMode | undefined;
  readonly osvScanner?: boolean | undefined;
  readonly osvScannerMode?: StaticAnalysisMode | undefined;
  readonly biome?: boolean | undefined;
  readonly biomeMode?: StaticAnalysisMode | undefined;
  readonly biomeIncludePlugins?: boolean | undefined;
  readonly ruff?: boolean | undefined;
  readonly ruffMode?: StaticAnalysisMode | undefined;
  readonly golangci?: boolean | undefined;
  readonly golangciMode?: StaticAnalysisMode | undefined;
  readonly knip?: boolean | undefined;
  readonly knipMode?: StaticAnalysisMode | undefined;
  readonly vulture?: boolean | undefined;
  readonly vultureMode?: StaticAnalysisMode | undefined;
  readonly astGrep?: boolean | undefined;
  readonly astGrepMode?: StaticAnalysisMode | undefined;
  readonly ty?: boolean | undefined;
  readonly tyMode?: StaticAnalysisMode | undefined;
  readonly hadolint?: boolean | undefined;
  readonly hadolintMode?: StaticAnalysisMode | undefined;
  readonly yamllint?: boolean | undefined;
  readonly yamllintMode?: StaticAnalysisMode | undefined;
  readonly tombi?: boolean | undefined;
  readonly tombiMode?: StaticAnalysisMode | undefined;
  readonly tsc?: boolean | undefined;
  readonly pyright?: boolean | undefined;
  readonly shfmt?: boolean | undefined;
  readonly psscriptanalyzer?: boolean | undefined;
  readonly dotnetFormat?: boolean | undefined;
  readonly commentLintScope?: "diff" | "repo" | undefined;
  readonly commentLintMaxFindings?: string | number | undefined;
}

export interface ChecksConfig {
  readonly languages: readonly string[];
  readonly tools: readonly string[];
  readonly staticAnalysis?: StaticAnalysisChecksConfig | undefined;
  readonly runChecks?: RunChecksConfig | undefined;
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
  readonly maxTurns?: number | undefined;
  readonly prompt?: string | undefined;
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
  readonly extensions: Readonly<Record<string, unknown>>;
}
