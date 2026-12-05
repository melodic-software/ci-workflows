import type {
  AgentAdapter,
  AgentInvocation,
  AgentProviderId,
  AgentUsage,
  FailureClass,
  ProcessRunner,
  ResolvedFactoryConfig,
  SandboxPolicy,
} from "../../shared/types.js";

export declare const SUPPORTED_PROVIDERS: readonly AgentProviderId[];
export declare const CODEX_DEFAULT_CREDENTIAL_ENV: "OPENAI_API_KEY";
export declare const GEMINI_DEFAULT_CREDENTIAL_ENV: "GEMINI_API_KEY";
export declare const CUSTOM_COMMAND_DEFAULT_CREDENTIAL_ENV: "CUSTOM_AGENT_TOKEN";
export declare const PROVIDER_CREDENTIAL_ENV: Readonly<
  Record<AgentProviderId, string>
>;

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

export declare function buildClaudeArgs(
  request: AgentInvocation,
): readonly string[];
export declare function buildCodexArgs(
  request: AgentInvocation,
): readonly string[];
export declare function buildGeminiArgs(
  request: AgentInvocation,
): readonly string[];
export declare function mapDisallowedToolsToGemini(
  tools: readonly string[] | undefined,
): readonly string[];

export declare function createClaudeAdapter(options?: {
  readonly binary?: string;
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function createCodexAdapter(options?: {
  readonly binary?: string;
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function createGeminiAdapter(options?: {
  readonly binary?: string;
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
export declare function createCustomCommandAdapter(options: {
  readonly command: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;

export declare function resolveStageAdapterConfig(
  config: Pick<ResolvedFactoryConfig, "routing">,
  stageName: string,
): {
  readonly providerId: AgentProviderId;
  readonly credentialEnvVar: string;
  readonly command?: readonly string[];
  readonly model?: string;
  readonly effort?: "low" | "medium" | "high" | "max";
  readonly maxTurns?: number;
};
export declare function resolveAgentAdapter(spec: {
  readonly providerId: AgentProviderId;
  readonly binary?: string;
  readonly command?: readonly string[];
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
}): AgentAdapter;
