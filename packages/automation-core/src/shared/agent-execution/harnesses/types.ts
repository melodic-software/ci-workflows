import type {
  AgentInvocation,
  AllowedEffect,
  AuthMode,
  DiscloseLimitsConfig,
  HarnessId,
  McpServerConfig,
} from "#shared/kernel/index.ts";

import type { HarnessFailureClassificationPolicy } from "../failure-classifier.ts";
import type { LiveLogParsedLine } from "../live-log.ts";
import type { ParsedStreamResult } from "../stream-state.ts";

export interface PrepareHarnessInput {
  readonly invocation: AgentInvocation;
  readonly promptText: string;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly mcpServers?: readonly McpServerConfig[] | undefined;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tempRootDir?: string | undefined;
  readonly runnerInstallRoot?: string | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
  readonly runId?: string | undefined;
  readonly enableProblemReportingMcp?: boolean | undefined;
}

type RestoreCheckout = () => void;

export interface PreparedHarnessInvocation {
  readonly harness: HarnessId;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly stdinText: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly isolatedHomeDir: string;
  readonly settingsFiles: readonly string[];
  readonly supportsNativeOutputSchema: boolean;
  readonly shellReachesAllHosts?: boolean | undefined;
  readonly discloseLimits?: DiscloseLimitsConfig | undefined;
  readonly harnessProblemsSinkPath?: string | undefined;
  readonly prepareCheckout?: (() => RestoreCheckout) | undefined;
  readonly cleanup: () => void;
}

export interface HarnessManagedSettingsCheckInput {
  readonly managedSettingsPath?: string | undefined;
  readonly authMode?: AuthMode | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly io?: Readonly<Record<string, unknown>> | undefined;
}

interface WebAccessReport {
  readonly evidence: string;
  readonly uncheckedMode: string | undefined;
  readonly problem: string | undefined;
}

export interface WebAccessWatch {
  readLine(line: string): void;
  report(stdout: string): WebAccessReport;
}

export interface SubagentTranscripts {
  readonly lines: readonly string[];
  readonly leftOut: number;
}

export interface SubagentInstructions {
  readonly subagents: string;
  readonly workflows?: string | undefined;
}

export interface SubagentSupport {
  readonly instructions: SubagentInstructions;
  leavesSandbox(line: string): boolean;
  readTranscripts(homeDir: string, maxBytes: number): SubagentTranscripts;
}

export interface HarnessDriver {
  readonly id: HarnessId;
  readonly supportsNativeOutputSchema: boolean;
  readonly defaultEnvVar: string;
  readonly ownedConfigKeys: readonly string[];
  readonly failureClassificationPolicy?: HarnessFailureClassificationPolicy | undefined;
  readonly mutatingTools: readonly string[];
  readonly subagents?: SubagentSupport | undefined;
  resolveTools(requestedTools: readonly string[]): readonly string[];
  parseStream(stdout: string, stdoutCut?: boolean, resultKept?: boolean): ParsedStreamResult;
  isResultLine?(line: string): boolean;
  createWebAccessWatch?(
    prepared: Pick<PreparedHarnessInvocation, "shellReachesAllHosts">,
  ): WebAccessWatch;
  parseLiveLogLine?(rawLine: string): LiveLogParsedLine | null;
  normalizeStructuredOutput?(
    rawOutput: unknown,
    originalSchema: Readonly<Record<string, unknown>>,
  ): unknown;
  verifyManagedSettings?(input: HarnessManagedSettingsCheckInput): void;
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation;
}
