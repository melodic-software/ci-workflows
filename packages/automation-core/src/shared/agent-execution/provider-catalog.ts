/**
 * Provider metadata and credential binding helpers.
 */

import {
  type AgentCredential,
  type AuthMode,
  type ProviderId,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import {
  parseStructuredAgentCredential,
  resolveSecretCredential,
  type SecretCommandExecutor,
} from "#shared/secrets/index.ts";

export interface ProviderMetadata {
  readonly id: ProviderId;
  readonly defaultHarness: "claude-code";
  readonly defaultAuthMode: AuthMode;
  readonly defaultEnvVar: string;
  readonly meteredEnvVar: string;
}

const ANTHROPIC: ProviderMetadata = Object.freeze({
  id: "anthropic",
  defaultHarness: "claude-code",
  defaultAuthMode: "oauth-secret",
  defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
  meteredEnvVar: "ANTHROPIC_API_KEY",
});

/** Looks up metadata for a canonical provider ID or harness alias. */
export function getProviderMetadata(
  providerOrHarness: string,
): ProviderMetadata {
  switch (providerOrHarness.trim().toLowerCase()) {
    case "anthropic":
    case "claude":
    case "claude-code":
      return ANTHROPIC;
    default:
      throw new SecurityGuardError(
        "UNKNOWN_PROVIDER",
        `unknown agent provider "${providerOrHarness}"`,
      );
  }
}

export interface ProviderCredentialBinding {
  readonly provider: ProviderId;
  readonly authMode: AuthMode;
  readonly envVar: string;
  readonly secretName: string;
}

/** Resolves the environment variable and secret name binding for a provider and auth mode. */
export function resolveProviderCredentialBinding(params: {
  readonly provider: string;
  readonly authMode?: AuthMode | undefined;
  readonly envMapping?: Readonly<Record<string, string>> | undefined;
}): ProviderCredentialBinding {
  const meta = getProviderMetadata(params.provider);
  const authMode = params.authMode ?? meta.defaultAuthMode;
  const baseEnvVar =
    authMode === "metered-api-key" ? meta.meteredEnvVar : meta.defaultEnvVar;
  const mappedSecret =
    params.envMapping?.[meta.id] ??
    params.envMapping?.[baseEnvVar] ??
    baseEnvVar;
  return Object.freeze({
    provider: meta.id,
    authMode,
    envVar: baseEnvVar,
    secretName: mappedSecret,
  });
}

/** Resolves the runtime credential value for a runner from environment or secret broker. */
export async function resolveRunnerCredentialValue(params: {
  readonly provider: string;
  readonly authMode?: AuthMode | undefined;
  readonly secretProvider?:
    | "oidc-token-broker"
    | "vault-exec"
    | "custom-command"
    | "env"
    | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly envMapping?: Readonly<Record<string, string>> | undefined;
  readonly command?: readonly string[] | undefined;
  readonly brokerUrl?: string | undefined;
  readonly oidcToken?: string | undefined;
  readonly executor?: SecretCommandExecutor | undefined;
}): Promise<AgentCredential> {
  const binding = resolveProviderCredentialBinding({
    provider: params.provider,
    authMode: params.authMode,
    envMapping: params.envMapping,
  });
  const secretProvider = params.secretProvider ?? "env";
  if (secretProvider === "env") {
    const raw = (params.env ?? process.env)[binding.envVar] ?? "";
    return parseStructuredAgentCredential(raw, {
      provider: "env",
      authMode: binding.authMode,
      envVar: binding.envVar,
      secretName: binding.secretName,
    });
  }
  return resolveSecretCredential({
    provider: secretProvider,
    authMode: binding.authMode,
    envVar: binding.envVar,
    secretName: binding.secretName,
    env: params.env,
    command: params.command,
    brokerUrl: params.brokerUrl,
    oidcToken: params.oidcToken,
    executor: params.executor,
  });
}
