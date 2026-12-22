/**
 * Zone 2 HarnessDriver contracts and prepared invocation descriptor.
 */

import type {
  AgentInvocation,
  AllowedEffect,
  DiscloseLimitsConfig,
  HarnessId,
  McpServerConfig,
} from "#shared/kernel/index.ts";

export interface PrepareHarnessInput {
  readonly invocation: AgentInvocation;
  readonly promptText: string;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly mcpServers?: readonly McpServerConfig[] | undefined;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly endpointUrl?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tempRootDir?: string | undefined;
  /** Runner install root; detected from the process ancestry in GitHub Actions when omitted. */
  readonly runnerInstallRoot?: string | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
}

export interface PreparedHarnessInvocation {
  readonly harness: HarnessId;
  readonly transportKind: "process" | "http";
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly endpointUrl?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly stdinText: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly isolatedHomeDir: string;
  readonly settingsFiles: readonly string[];
  readonly supportsNativeOutputSchema: boolean;
  readonly discloseLimits?: DiscloseLimitsConfig | undefined;
  readonly cleanup: () => void;
}

export interface HarnessDriver {
  readonly id: HarnessId;
  readonly supportsNativeOutputSchema: boolean;
  readonly defaultEnvVar: string;
  readonly ownedConfigKeys: readonly string[];
  prepareInvocation(input: PrepareHarnessInput): PreparedHarnessInvocation;
}
