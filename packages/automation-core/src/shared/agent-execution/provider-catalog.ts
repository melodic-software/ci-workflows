/**
 * Provider and harness routing catalog, OTel GenAI system mappings, and credential binding helpers.
 */

import {
  type AgentCredential,
  type AuthMode,
  type HarnessId,
  type ProviderId,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import {
  parseStructuredAgentCredential,
  resolveSecretCredential,
  type SecretCommandExecutor,
} from "#shared/secrets/index.ts";

export const AGENT_PROVIDER_IDS = Object.freeze({
  CLAUDE: "anthropic" as const,
  CODEX: "openai" as const,
  GEMINI: "google" as const,
  OLLAMA: "ollama" as const,
  VLLM: "vllm" as const,
  OPENAI_COMPATIBLE: "openai-compatible" as const,
  CUSTOM_COMMAND: "custom-command" as const,
});

export const SUPPORTED_PROVIDERS: readonly ProviderId[] = Object.freeze([
  "anthropic",
  "openai",
  "google",
  "ollama",
  "vllm",
  "openai-compatible",
  "custom-command",
]);

export const PROVIDER_GEN_AI_SYSTEM: Readonly<Record<ProviderId, string>> =
  Object.freeze({
    anthropic: "anthropic",
    openai: "openai",
    google: "gcp.vertex_ai",
    ollama: "ollama",
    vllm: "vllm",
    "openai-compatible": "openai",
    "custom-command": "custom",
  });

export const PROVIDER_CREDENTIAL_ENV: Readonly<Record<string, string>> =
  Object.freeze({
    anthropic: "CLAUDE_CODE_OAUTH_TOKEN",
    "anthropic-metered": "ANTHROPIC_API_KEY",
    openai: "OPENAI_API_KEY",
    google: "GEMINI_API_KEY",
    ollama: "OLLAMA_API_KEY",
    vllm: "VLLM_API_KEY",
    "openai-compatible": "OPENAI_API_KEY",
    "custom-command": "AUTOMATION_CUSTOM_CREDENTIAL",
    "claude-code": "CLAUDE_CODE_OAUTH_TOKEN",
    "codex-cli": "OPENAI_API_KEY",
    "gemini-cli": "GEMINI_API_KEY",
    opencode: "OPENAI_API_KEY",
    "openai-compatible-http": "OPENAI_API_KEY",
  });

export interface ProviderMetadata {
  readonly id: ProviderId;
  readonly genAiSystem: string;
  readonly defaultHarness: HarnessId;
  readonly defaultAuthMode: AuthMode;
  readonly defaultEnvVar: string;
  readonly meteredEnvVar: string;
}

export const PROVIDER_CATALOG: Readonly<Record<ProviderId, ProviderMetadata>> =
  Object.freeze({
    anthropic: Object.freeze({
      id: "anthropic",
      genAiSystem: "anthropic",
      defaultHarness: "claude-code",
      defaultAuthMode: "oauth-secret",
      defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
      meteredEnvVar: "ANTHROPIC_API_KEY",
    }),
    openai: Object.freeze({
      id: "openai",
      genAiSystem: "openai",
      defaultHarness: "codex-cli",
      defaultAuthMode: "oauth-secret",
      defaultEnvVar: "OPENAI_API_KEY",
      meteredEnvVar: "OPENAI_API_KEY",
    }),
    google: Object.freeze({
      id: "google",
      genAiSystem: "gcp.vertex_ai",
      defaultHarness: "gemini-cli",
      defaultAuthMode: "oauth-secret",
      defaultEnvVar: "GEMINI_API_KEY",
      meteredEnvVar: "GEMINI_API_KEY",
    }),
    ollama: Object.freeze({
      id: "ollama",
      genAiSystem: "ollama",
      defaultHarness: "openai-compatible-http",
      defaultAuthMode: "self-hosted-none",
      defaultEnvVar: "OLLAMA_API_KEY",
      meteredEnvVar: "OLLAMA_API_KEY",
    }),
    vllm: Object.freeze({
      id: "vllm",
      genAiSystem: "vllm",
      defaultHarness: "openai-compatible-http",
      defaultAuthMode: "self-hosted-none",
      defaultEnvVar: "VLLM_API_KEY",
      meteredEnvVar: "VLLM_API_KEY",
    }),
    "openai-compatible": Object.freeze({
      id: "openai-compatible",
      genAiSystem: "openai",
      defaultHarness: "openai-compatible-http",
      defaultAuthMode: "metered-api-key",
      defaultEnvVar: "OPENAI_API_KEY",
      meteredEnvVar: "OPENAI_API_KEY",
    }),
    "custom-command": Object.freeze({
      id: "custom-command",
      genAiSystem: "custom",
      defaultHarness: "opencode",
      defaultAuthMode: "metered-api-key",
      defaultEnvVar: "AUTOMATION_CUSTOM_CREDENTIAL",
      meteredEnvVar: "AUTOMATION_CUSTOM_CREDENTIAL",
    }),
  });

/** Looks up metadata for a canonical provider ID or harness alias. */
export function getProviderMetadata(
  providerOrHarness: string,
): ProviderMetadata {
  const normalized = providerOrHarness.trim().toLowerCase();
  if (normalized in PROVIDER_CATALOG) {
    return PROVIDER_CATALOG[normalized as ProviderId];
  }
  switch (normalized) {
    case "claude":
    case "claude-code":
      return PROVIDER_CATALOG.anthropic;
    case "codex":
    case "codex-cli":
      return PROVIDER_CATALOG.openai;
    case "gemini":
    case "gemini-cli":
      return PROVIDER_CATALOG.google;
    case "openai-compatible-http":
      return PROVIDER_CATALOG["openai-compatible"];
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
