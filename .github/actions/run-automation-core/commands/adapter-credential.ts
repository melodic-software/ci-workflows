import process from "node:process";

import type { AgentCredential, AuthMode } from "#automation-core";
import {
  getProviderMetadata,
  resolveProviderCredentialBinding,
  resolveRunnerCredentialValue,
} from "#automation-core/agent-execution";
import {
  formatAdapterResult,
  mapCredentialKindToAuthMode,
} from "./adapter-payload.ts";
import type { CommandResult } from "./batch.ts";
import { readTrimmedString } from "./payload.ts";

const PAID_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
]);

type Env = Readonly<Record<string, string | undefined>>;

/** Pay-per-use keys count only while the switch is exactly `true`. */
const withActiveKeys = (env: Env): Env =>
  env.METERED_API_KEYS_ENABLED === "true"
    ? env
    : Object.fromEntries(
        Object.entries(env).filter(([name]) => !PAID_PROVIDER_KEYS.has(name)),
      );

export interface AdapterCredentialSelection {
  readonly authMode: AuthMode | undefined;
  readonly envVar: string;
  readonly secretName: string;
  readonly envOverlay: Readonly<Record<string, string | undefined>>;
  readonly envMapping: Readonly<Record<string, string>>;
}

export function resolveAdapterCredentialSelection(params: {
  readonly provider: string;
  readonly credentialKind?: unknown;
  readonly explicitEnvVar?: unknown;
  readonly explicitSecretName?: unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
}): AdapterCredentialSelection {
  const meta = getProviderMetadata(params.provider);
  const kind = String(params.credentialKind ?? "")
    .trim()
    .toLowerCase();
  const isFallback = kind === "fallback";
  const authMode = mapCredentialKindToAuthMode(params.credentialKind);
  const binding = resolveProviderCredentialBinding({
    provider: meta.id,
    ...(authMode !== undefined ? { authMode } : {}),
  });
  const explicitEnv = readTrimmedString(params.explicitEnvVar);
  const explicitSecret = readTrimmedString(params.explicitSecretName);

  if (isFallback) {
    const sourceEnv = explicitEnv || "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";
    const secretName = explicitSecret || sourceEnv;
    const rawValue = params.env[sourceEnv] ?? "";
    return {
      authMode,
      envVar: binding.envVar,
      secretName,
      envOverlay: { ...params.env, [binding.envVar]: rawValue },
      envMapping: { [binding.envVar]: secretName },
    };
  }

  const targetEnv = explicitEnv || binding.envVar;
  const directValue = String(params.env[targetEnv] ?? "");
  const byoValue = String(params.env.AGENT_CREDENTIAL ?? "");

  let resolvedValue = directValue;
  let secretName = explicitSecret || binding.secretName;
  if (resolvedValue.trim() === "" && byoValue.trim() !== "") {
    resolvedValue = byoValue;
    secretName = explicitSecret || "AGENT_CREDENTIAL";
  }

  const needsOverlay =
    targetEnv !== binding.envVar || resolvedValue !== directValue;
  return {
    authMode,
    envVar: binding.envVar,
    secretName,
    envOverlay: needsOverlay
      ? { ...params.env, [binding.envVar]: resolvedValue }
      : params.env,
    envMapping: { [binding.envVar]: secretName },
  };
}

function isBlank(value: unknown): boolean {
  return String(value ?? "").trim() === "";
}

function lacksOnlyItsApiKey(params: {
  readonly credentialKind?: unknown;
  readonly explicitEnvVar?: unknown;
  readonly explicitSecretName?: unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  return (
    mapCredentialKindToAuthMode(params.credentialKind) === "metered-api-key" &&
    isBlank(params.explicitEnvVar) &&
    isBlank(params.explicitSecretName) &&
    isBlank(params.env.ANTHROPIC_API_KEY) &&
    isBlank(params.env.AGENT_CREDENTIAL) &&
    !isBlank(params.env.CLAUDE_CODE_OAUTH_TOKEN)
  );
}

export async function loadAdapterCredential(params: {
  readonly providerId: string;
  readonly credentialKind?: unknown;
  readonly explicitEnvVar?: unknown;
  readonly explicitSecretName?: unknown;
  readonly model: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<
  | {
      readonly ok: true;
      readonly credential: AgentCredential;
      readonly secretName: string;
    }
  | { readonly ok: false; readonly failureResult: CommandResult }
> {
  const env = withActiveKeys(params.env);
  const usesSubscription = lacksOnlyItsApiKey({ ...params, env });
  if (usesSubscription) {
    process.stderr.write(
      "::notice::CLAUDE_API_KEY was not passed or METERED_API_KEYS_ENABLED is not true, so this run uses the subscription token CLAUDE_CODE_OAUTH_TOKEN\n",
    );
  }
  const selection = resolveAdapterCredentialSelection({
    provider: params.providerId,
    credentialKind: usesSubscription ? "subscription" : params.credentialKind,
    explicitEnvVar: params.explicitEnvVar,
    explicitSecretName: params.explicitSecretName,
    env,
  });
  let credential: AgentCredential | undefined;
  try {
    credential = await resolveRunnerCredentialValue({
      provider: params.providerId,
      ...(selection.authMode !== undefined
        ? { authMode: selection.authMode }
        : {}),
      env: selection.envOverlay,
      envMapping: selection.envMapping,
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "SECRET_MISSING"
    ) {
      credential = undefined;
    } else {
      throw error;
    }
  }

  if (credential === undefined || credential.value.trim() === "") {
    return {
      ok: false,
      failureResult: formatAdapterResult({
        resultJson: {
          ok: false,
          providerId: params.providerId,
          code: "auth",
          message: `missing required credential ${selection.secretName} for ${params.providerId} adapter`,
        },
        outcome: "failure",
        failureClass: "auth",
        modelsUsed: params.model,
        credential: selection.secretName,
      }),
    };
  }
  return {
    ok: true,
    secretName: selection.secretName,
    credential,
  };
}
