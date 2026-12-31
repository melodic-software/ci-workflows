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
  readonly discloseLimits?: DiscloseLimitsConfig | undefined;
  readonly harnessProblemsSinkPath?: string | undefined;
  /** Changes the checkout for as long as the command runs, and returns the function that restores it. */
  readonly prepareCheckout?: (() => () => void) | undefined;
  readonly cleanup: () => void;
}

export interface HarnessManagedSettingsCheckInput {
  readonly managedSettingsPath?: string | undefined;
  readonly authMode?: AuthMode | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly io?: Readonly<Record<string, unknown>> | undefined;
}

export interface WebAccessReport {
  readonly evidence: string;
  readonly problem: string | undefined;
}

export interface HarnessDriver {
  readonly id: HarnessId;
  readonly supportsNativeOutputSchema: boolean;
  readonly defaultEnvVar: string;
  readonly ownedConfigKeys: readonly string[];
  readonly failureClassificationPolicy?: HarnessFailureClassificationPolicy | undefined;
  readonly mutatingTools: readonly string[];
  resolveTools(requestedTools: readonly string[]): readonly string[];
  parseStream(stdout: string, stdoutCut?: boolean): ParsedStreamResult;
  inspectWebAccess?(stdout: string): WebAccessReport;
  parseLiveLogLine?(rawLine: string): LiveLogParsedLine | null;
  normalizeStructuredOutput?(
    rawOutput: unknown,
    originalSchema: Readonly<Record<string, unknown>>,
  ): unknown;
  verifyManagedSettings?(input: HarnessManagedSettingsCheckInput): void;
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation;
}
