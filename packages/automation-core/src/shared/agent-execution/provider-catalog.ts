import { activeKillSwitch, type EffectiveSwitches } from "#shared/configuration/index.ts";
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

export interface ProviderMetadata {
  readonly id: ProviderId;
  readonly defaultHarness: HarnessId;
  readonly defaultAuthMode: AuthMode;
  readonly defaultEnvVar: string;
  readonly meteredEnvVar: string;
  readonly supportsFallbackCredential: boolean;
  readonly oauthCredentialFormat: "token" | "json-document";
}

export const PROVIDER_CATALOG: Readonly<Record<ProviderId, ProviderMetadata>> = Object.freeze({
  anthropic: Object.freeze({
    id: "anthropic",
    defaultHarness: "claude-code",
    defaultAuthMode: "oauth-secret",
    defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
    meteredEnvVar: "ANTHROPIC_API_KEY",
    supportsFallbackCredential: true,
    oauthCredentialFormat: "token",
  }),
  openai: Object.freeze({
    id: "openai",
    defaultHarness: "codex",
    defaultAuthMode: "oauth-secret",
    defaultEnvVar: "CODEX_AUTH_JSON",
    meteredEnvVar: "OPENAI_API_KEY",
    supportsFallbackCredential: false,
    oauthCredentialFormat: "json-document",
  }),
  google: Object.freeze({
    id: "google",
    defaultHarness: "gemini",
    defaultAuthMode: "metered-api-key",
    defaultEnvVar: "GEMINI_API_KEY",
    meteredEnvVar: "GEMINI_API_KEY",
    supportsFallbackCredential: false,
    oauthCredentialFormat: "token",
  }),
});

const PROVIDER_ALIASES: Readonly<Record<string, ProviderId>> = Object.freeze({
  anthropic: "anthropic",
  claude: "anthropic",
  "claude-code": "anthropic",
  openai: "openai",
  codex: "openai",
  google: "google",
  gemini: "google",
});

function lookupProvider(providerOrHarness: string): ProviderMetadata | undefined {
  const normalized = providerOrHarness.trim().toLowerCase();
  const providerId = Object.hasOwn(PROVIDER_ALIASES, normalized)
    ? PROVIDER_ALIASES[normalized]
    : undefined;
  return providerId === undefined ? undefined : PROVIDER_CATALOG[providerId];
}

export function getProviderMetadata(providerOrHarness: string): ProviderMetadata {
  const metadata = lookupProvider(providerOrHarness);
  if (metadata === undefined) {
    throw new SecurityGuardError(
      "UNKNOWN_PROVIDER",
      `unknown agent provider "${providerOrHarness}"`,
    );
  }
  return metadata;
}

export function providerSupportsFallbackCredential(providerOrHarness: string): boolean {
  return lookupProvider(providerOrHarness)?.supportsFallbackCredential ?? false;
}

interface PartitionFallback {
  readonly provider: ProviderId;
  readonly credentialKind: "fallback" | "api-key";
}

export function selectPartitionFallback(params: {
  readonly primary: string;
  readonly allowedHarnesses: readonly HarnessId[];
  readonly switches: EffectiveSwitches;
  readonly meteredAvailability: Readonly<Partial<Record<ProviderId, boolean>>>;
}): PartitionFallback | undefined {
  const primary = lookupProvider(params.primary);
  const { allowedHarnesses, switches } = params;
  if (!primary || !allowedHarnesses.includes(primary.defaultHarness)) return undefined;

  for (const harness of allowedHarnesses) {
    const candidate = getProviderMetadata(harness);
    if (activeKillSwitch(candidate.id, switches)) continue;
    if (candidate.supportsFallbackCredential) {
      return { provider: candidate.id, credentialKind: "fallback" };
    }
    if (
      candidate.id !== primary.id &&
      candidate.defaultAuthMode === "metered-api-key" &&
      switches.meteredApiKeysEnabled &&
      params.meteredAvailability[candidate.id]
    ) {
      return { provider: candidate.id, credentialKind: "api-key" };
    }
  }
  return undefined;
}

export interface ProviderCredentialBinding {
  readonly provider: ProviderId;
  readonly authMode: AuthMode;
  readonly envVar: string;
  readonly secretName: string;
}

export function resolveProviderCredentialBinding(params: {
  readonly provider: string;
  readonly authMode?: AuthMode | undefined;
  readonly envMapping?: Readonly<Record<string, string>> | undefined;
}): ProviderCredentialBinding {
  const meta = getProviderMetadata(params.provider);
  const authMode = params.authMode ?? meta.defaultAuthMode;
  const baseEnvVar = authMode === "metered-api-key" ? meta.meteredEnvVar : meta.defaultEnvVar;
  const mappedSecret =
    params.envMapping?.[meta.id] ?? params.envMapping?.[baseEnvVar] ?? baseEnvVar;
  return Object.freeze({
    provider: meta.id,
    authMode,
    envVar: baseEnvVar,
    secretName: mappedSecret,
  });
}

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
  const meta = getProviderMetadata(params.provider);
  const binding = resolveProviderCredentialBinding({
    provider: params.provider,
    authMode: params.authMode,
    envMapping: params.envMapping,
  });
  const preserveJsonDocument =
    binding.authMode === "oauth-secret" && meta.oauthCredentialFormat === "json-document";
  const secretProvider = params.secretProvider ?? "env";
  if (secretProvider === "env") {
    const raw = (params.env ?? process.env)[binding.envVar] ?? "";
    return parseStructuredAgentCredential(raw, {
      provider: "env",
      authMode: binding.authMode,
      envVar: binding.envVar,
      secretName: binding.secretName,
      preserveJsonDocument,
    });
  }
  return resolveSecretCredential({
    provider: secretProvider,
    authMode: binding.authMode,
    envVar: binding.envVar,
    secretName: binding.secretName,
    preserveJsonDocument,
    env: params.env,
    command: params.command,
    brokerUrl: params.brokerUrl,
    oidcToken: params.oidcToken,
    executor: params.executor,
  });
}
