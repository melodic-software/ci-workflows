import type {
  AgentAdapter,
  AgentInvocation,
  AgentProviderId,
  AgentUsage,
  FailureClass,
  ProcessRunner,
  ProviderTierRouting,
  ResolvedFactoryConfig,
  SandboxPolicy,
} from "../../shared/types.js";
import type { CanonicalCapability } from "./capabilities.ts";
import type {
  ClassifiedExecutionFailure,
  ErrorClassifierMiddlewareOptions,
  HandoffReason,
} from "./middleware/error-classifier.ts";
import type { ExternalSandboxMiddlewareOptions } from "./middleware/external-sandbox.ts";
import type { OtelTelemetryMiddlewareOptions } from "./middleware/otel-telemetry.ts";
import type { SecretScrubMiddlewareOptions } from "./middleware/secret-scrub.ts";
import type { StreamParserMiddlewareOptions } from "./middleware/stream-parser.ts";
import type { TraceContextMiddlewareOptions } from "./middleware/trace-context.ts";
import type {
  AgentCommandSpec,
  AgentEnvironmentSetup,
  AgentMiddleware,
  AgentNext,
  AgentPipelineContext,
  AgentRawExecution,
  AgentSandboxCommand,
  AgentTelemetryRecord,
  AgentTraceState,
  PrepareSandboxNext,
  StandardAdapterDefinition,
  StandardAdapterOptions,
  TerminalAgentAdapter,
} from "./pipeline-types.ts";
import type {
  ProviderCliSpec,
  ProviderCredentialBinding,
  ProviderMetadata,
} from "./provider-catalog.ts";

export type {
  AgentCommandSpec,
  AgentEnvironmentSetup,
  AgentMiddleware,
  AgentNext,
  AgentPipelineContext,
  AgentRawExecution,
  AgentSandboxCommand,
  AgentTelemetryRecord,
  AgentTraceState,
  CanonicalCapability,
  ClassifiedExecutionFailure,
  ErrorClassifierMiddlewareOptions,
  ExternalSandboxMiddlewareOptions,
  HandoffReason,
  OtelTelemetryMiddlewareOptions,
  PrepareSandboxNext,
  ProviderCliSpec,
  ProviderCredentialBinding,
  ProviderMetadata,
  SecretScrubMiddlewareOptions,
  StandardAdapterDefinition,
  StandardAdapterOptions,
  StreamParserMiddlewareOptions,
  TerminalAgentAdapter,
  TraceContextMiddlewareOptions,
};

export declare const SUPPORTED_PROVIDERS: readonly AgentProviderId[];
export declare const CLAUDE_DEFAULT_CREDENTIAL_ENV: "ANTHROPIC_API_KEY";
export declare const CODEX_DEFAULT_CREDENTIAL_ENV: "OPENAI_API_KEY";
export declare const GEMINI_DEFAULT_CREDENTIAL_ENV: "GEMINI_API_KEY";
export declare const CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV: "CUSTOM_AGENT_TOKEN";
export declare const PROVIDER_CREDENTIAL_ENV: Readonly<
  Record<AgentProviderId, string>
>;
export declare const PROVIDER_CATALOG: Readonly<
  Record<AgentProviderId, ProviderMetadata>
>;
export declare function getProviderMetadata(
  providerId: string,
): ProviderMetadata;
export declare function getProviderTierRouting(
  providerId: string,
): ProviderTierRouting;
export declare const PROVIDER_GEN_AI_SYSTEM: Readonly<
  Record<AgentProviderId, string>
>;
export declare const CANONICAL_CAPABILITIES: readonly CanonicalCapability[];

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

export declare function toCanonicalCapability(
  raw: string,
): CanonicalCapability | null;
export declare function normalizeCapabilities(
  tools: readonly string[] | undefined,
): readonly CanonicalCapability[];
export declare function resolveEffectiveCapabilities(
  request: Pick<
    AgentInvocation,
    "allowedTools" | "disallowedTools" | "permissionMode"
  >,
): ReadonlySet<CanonicalCapability>;
export declare function canEditWorkspace(
  request: Pick<
    AgentInvocation,
    "allowedTools" | "disallowedTools" | "permissionMode"
  >,
): boolean;
export declare function canUseWeb(
  request: Pick<
    AgentInvocation,
    "allowedTools" | "disallowedTools" | "permissionMode"
  >,
): boolean;
export declare function capabilitiesToClaudeTools(
  capabilities: readonly CanonicalCapability[],
): readonly string[];
export declare function capabilitiesToGeminiTools(
  capabilities: readonly CanonicalCapability[],
): readonly string[];
export declare function mapToolsToClaude(
  tools: readonly string[] | undefined,
): readonly string[];
export declare function mapDisallowedToolsToGemini(
  tools: readonly string[] | undefined,
): readonly string[];

export declare function resolveClaudeCredentialEnvVar(
  envVar: string | undefined,
): string;
export declare function buildClaudeArgs(
  request: AgentInvocation,
  runtime?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly findRunnerRoot?: () => string | undefined;
    readonly warn?: (message: string) => void;
    readonly platform?: NodeJS.Platform;
  },
): readonly string[];
export declare function claudeHostProblem(
  binary: string,
  spawn?: (
    command: string,
    args: readonly string[],
    options: { encoding: "utf8"; stdio: ["ignore", "pipe", "ignore"] },
  ) => {
    error?: (Error & { code?: string }) | undefined;
    status: number | null;
    stdout?: string | null;
  },
):
  | { code: "sandbox-unavailable" | "install-failed"; message: string }
  | undefined;
export declare function buildCodexArgs(
  request: AgentInvocation,
): readonly string[];
export declare function buildGeminiArgs(
  request: AgentInvocation,
): readonly string[];

export declare function assertExternalSandbox(
  policy: SandboxPolicy,
  options: Pick<
    ExternalSandboxMiddlewareOptions,
    "providerId" | "providerLabel" | "egressDescription"
  >,
): void;
export declare function handoffReasonForFailureClass(
  code: FailureClass,
): HandoffReason | undefined;
export declare function classifyExecutionFailure(params: {
  readonly providerLabel: string;
  readonly rawExecution: AgentRawExecution;
  readonly parsedStream?: ReturnType<typeof parseAgentStream>;
}): ClassifiedExecutionFailure | null;
export declare function withTraceContext(
  options?: TraceContextMiddlewareOptions,
): AgentMiddleware;
export declare function withExternalSandbox(
  options: ExternalSandboxMiddlewareOptions,
): AgentMiddleware;
export declare function withSecretScrub(
  options?: SecretScrubMiddlewareOptions,
): AgentMiddleware;
export declare function withErrorClassifier(
  options?: ErrorClassifierMiddlewareOptions,
): AgentMiddleware;
export declare function withStreamParser(
  options?: StreamParserMiddlewareOptions,
): AgentMiddleware;
export declare function withOtelTelemetry(
  options?: OtelTelemetryMiddlewareOptions,
): AgentMiddleware;
export declare function createAgentPipeline(
  middlewares: readonly AgentMiddleware[],
  terminalAdapter: TerminalAgentAdapter,
): AgentAdapter;
export declare function createProcessTerminalAdapter(
  definition: StandardAdapterDefinition,
  options?: StandardAdapterOptions,
): TerminalAgentAdapter;
export declare function createStandardAgentAdapter(
  definition: StandardAdapterDefinition,
  options?: StandardAdapterOptions,
): AgentAdapter;

export declare function createClaudeAdapter(
  options?: StandardAdapterOptions,
): AgentAdapter;
export declare function createCodexAdapter(
  options?: StandardAdapterOptions,
): AgentAdapter;
export declare function createGeminiAdapter(
  options?: StandardAdapterOptions,
): AgentAdapter;
export declare function createCustomCommandAdapter(
  options: StandardAdapterOptions & { readonly command: readonly string[] },
): AgentAdapter;

export declare function resolveStageAdapterConfig(
  config: Pick<ResolvedFactoryConfig, "routing">,
  stageName: string,
): {
  readonly providerId: AgentProviderId;
  readonly credentialEnvVar: string;
  readonly command?: readonly string[];
  readonly model?: string;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly maxTurns?: number;
};
export declare function resolveAgentAdapter(spec: {
  readonly providerId: AgentProviderId;
  readonly binary?: string;
  readonly command?: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
  readonly timeoutMs?: number;
  readonly onTelemetry?: StandardAdapterOptions["onTelemetry"];
  readonly otelOutputFile?: string;
  readonly middlewares?: readonly AgentMiddleware[];
  readonly now?: () => number;
}): AgentAdapter;
