/**
 * Single declarative provider metadata catalog (OCP / SSOT).
 * Adding a new AI provider registers its credential env vars, OTel gen_ai.system,
 * sandbox default, OTLP hook env, and CLI install specification in one place.
 */

import {
  AGENT_PROVIDER_IDS,
  PROVIDER_TIER_ROUTING,
} from "../../shared/constants.mjs";
import type {
  AgentProviderId,
  ProviderTierRouting,
} from "../../shared/types.ts";

export interface ProviderCredentialBinding {
  readonly envVar: string;
  readonly secretName: string;
}

export interface ProviderCliSpec {
  readonly installable: boolean;
  readonly package?: string;
  readonly bin?: string;
  readonly defaultVersion?: string;
  readonly allowLatest?: boolean;
  readonly versionEnv?: string;
  readonly versionFlag?: string;
  readonly credentialEnv?: string;
  readonly missingCredentialMessage?: string;
}

export interface ProviderMetadata {
  readonly id: AgentProviderId;
  readonly label: string;
  readonly genAiSystem: string;
  readonly credentialEnvVar: string;
  readonly runnerCredentialEnv: string;
  readonly requiresCredential: boolean;
  readonly requiresCommand: boolean;
  readonly defaultSandboxMode: "external" | "bwrap";
  readonly otlpEnv: Readonly<Record<string, string>>;
  readonly credentialKinds?: Readonly<
    Record<string, ProviderCredentialBinding>
  >;
  readonly routing: ProviderTierRouting;
  readonly cli: ProviderCliSpec;
}

export const RUNNER_FALLBACK_CREDENTIAL_ENV = "FACTORY_AGENT_CREDENTIAL";

export const PROVIDER_CATALOG: Readonly<
  Record<AgentProviderId, ProviderMetadata>
> = Object.freeze({
  claude: Object.freeze({
    id: "claude",
    label: "ClaudeAdapter",
    genAiSystem: "anthropic",
    credentialEnvVar: "ANTHROPIC_API_KEY",
    runnerCredentialEnv: "FACTORY_CLAUDE_CREDENTIAL",
    requiresCredential: true,
    requiresCommand: false,
    defaultSandboxMode: "external",
    otlpEnv: Object.freeze({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
    }),
    credentialKinds: Object.freeze({
      "api-key": Object.freeze({
        envVar: "ANTHROPIC_API_KEY",
        secretName: "CLAUDE_API_KEY",
      }),
      subscription: Object.freeze({
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
        secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      }),
      fallback: Object.freeze({
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
        secretName: "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      }),
    }),
    routing: PROVIDER_TIER_ROUTING[AGENT_PROVIDER_IDS.CLAUDE],
    cli: Object.freeze({
      installable: true,
      package: "@anthropic-ai/claude-code",
      bin: "claude",
      defaultVersion: "latest",
      allowLatest: true,
      versionEnv: "CLAUDE_CLI_VERSION",
      versionFlag: "cli-version for claude",
      credentialEnv: "HAS_CLAUDE_CREDENTIAL",
      missingCredentialMessage:
        "Claude credential secret is unset for adapter=claude; skipping CLI install so invoke-agent-adapter reports lane-class=auth.",
    }),
  }),
  codex: Object.freeze({
    id: "codex",
    label: "CodexAdapter",
    genAiSystem: "openai",
    credentialEnvVar: "OPENAI_API_KEY",
    runnerCredentialEnv: "FACTORY_OPENAI_CREDENTIAL",
    requiresCredential: true,
    requiresCommand: false,
    defaultSandboxMode: "external",
    otlpEnv: Object.freeze({}),
    routing: PROVIDER_TIER_ROUTING[AGENT_PROVIDER_IDS.CODEX],
    cli: Object.freeze({
      installable: true,
      package: "@openai/codex",
      bin: "codex",
      defaultVersion: "0.174.0",
      allowLatest: false,
      versionEnv: "CODEX_CLI_VERSION",
      versionFlag: "codex-cli-version",
      credentialEnv: "HAS_OPENAI_KEY",
      missingCredentialMessage:
        "OPENAI_API_KEY secret is unset for adapter=codex; skipping CLI install so invoke-agent-adapter reports lane-class=auth.",
    }),
  }),
  gemini: Object.freeze({
    id: "gemini",
    label: "GeminiAdapter",
    genAiSystem: "google",
    credentialEnvVar: "GEMINI_API_KEY",
    runnerCredentialEnv: "FACTORY_GEMINI_CREDENTIAL",
    requiresCredential: true,
    requiresCommand: false,
    defaultSandboxMode: "external",
    otlpEnv: Object.freeze({}),
    routing: PROVIDER_TIER_ROUTING[AGENT_PROVIDER_IDS.GEMINI],
    cli: Object.freeze({
      installable: true,
      package: "@google/gemini-cli",
      bin: "gemini",
      defaultVersion: "0.72.0",
      allowLatest: false,
      versionEnv: "GEMINI_CLI_VERSION",
      versionFlag: "gemini-cli-version",
      credentialEnv: "HAS_GEMINI_KEY",
      missingCredentialMessage:
        "GEMINI_API_KEY secret is unset for adapter=gemini; skipping CLI install so invoke-agent-adapter reports lane-class=auth.",
    }),
  }),
  "custom-command": Object.freeze({
    id: "custom-command",
    label: "custom command",
    genAiSystem: "custom-command",
    credentialEnvVar: "CUSTOM_AGENT_TOKEN",
    runnerCredentialEnv: "FACTORY_CUSTOM_CREDENTIAL",
    requiresCredential: false,
    requiresCommand: true,
    defaultSandboxMode: "bwrap",
    otlpEnv: Object.freeze({}),
    routing: PROVIDER_TIER_ROUTING[AGENT_PROVIDER_IDS.CUSTOM_COMMAND],
    cli: Object.freeze({
      installable: false,
    }),
  }),
});

export const SUPPORTED_PROVIDERS: readonly AgentProviderId[] = Object.freeze(
  Object.keys(PROVIDER_CATALOG) as AgentProviderId[],
);

export const PROVIDER_CREDENTIAL_ENV: Readonly<
  Record<AgentProviderId, string>
> = Object.freeze(
  Object.fromEntries(
    SUPPORTED_PROVIDERS.map((id) => [
      id,
      PROVIDER_CATALOG[id].credentialEnvVar,
    ]),
  ) as Record<AgentProviderId, string>,
);

export const PROVIDER_GEN_AI_SYSTEM: Readonly<Record<AgentProviderId, string>> =
  Object.freeze(
    Object.fromEntries(
      SUPPORTED_PROVIDERS.map((id) => [id, PROVIDER_CATALOG[id].genAiSystem]),
    ) as Record<AgentProviderId, string>,
  );

export { PROVIDER_TIER_ROUTING };

/**
 * Look up declarative capability-tier routing metadata for a supported provider.
 */
export function getProviderTierRouting(
  providerId: string,
): ProviderTierRouting {
  return getProviderMetadata(providerId).routing;
}

/**
 * Look up declarative metadata for a supported provider; throws `RangeError` if unknown.
 */
export function getProviderMetadata(providerId: string): ProviderMetadata {
  if (!Object.hasOwn(PROVIDER_CATALOG, providerId)) {
    throw new RangeError(
      `unsupported agent provider "${String(providerId)}"; supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
    );
  }
  return PROVIDER_CATALOG[providerId as AgentProviderId];
}

/**
 * Resolve the effective credential env var and secret name for a provider and optional credential kind.
 */
export function resolveProviderCredentialBinding(
  providerId: AgentProviderId,
  credentialKind?: string,
): ProviderCredentialBinding {
  const meta = getProviderMetadata(providerId);
  const kind = typeof credentialKind === "string" ? credentialKind.trim() : "";
  if (
    kind !== "" &&
    meta.credentialKinds !== undefined &&
    Object.hasOwn(meta.credentialKinds, kind)
  ) {
    const binding = meta.credentialKinds[kind];
    if (binding !== undefined) {
      return binding;
    }
  }
  return Object.freeze({
    envVar: meta.credentialEnvVar,
    secretName: meta.credentialEnvVar,
  });
}

/**
 * Read the runner-staged credential secret value for a provider from an environment map.
 */
export function resolveRunnerCredentialValue(
  providerId: AgentProviderId,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const meta = getProviderMetadata(providerId);
  return (
    env[meta.runnerCredentialEnv] ?? env[RUNNER_FALLBACK_CREDENTIAL_ENV] ?? ""
  );
}
