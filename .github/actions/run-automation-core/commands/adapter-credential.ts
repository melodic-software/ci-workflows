import process from "node:process";

import type { AgentCredential, AuthMode } from "#automation-core";
import {
  getProviderMetadata,
  resolveProviderCredentialBinding,
  resolveRunnerCredentialValue,
} from "#automation-core/agent-execution";

import { formatAdapterResult, mapCredentialKindToAuthMode } from "./adapter-payload.ts";
import type { CommandResult } from "./batch.ts";
import { readTrimmedString } from "./payload.ts";

const PAID_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
]);

const PAID_PROVIDER_KEY_PATTERN = /^[A-Z][A-Z0-9_]*_CLAUDE_API_KEY$/u;
const ROLE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/iu;

type Env = Readonly<Record<string, string | undefined>>;

const isPaidProviderKey = (name: string): boolean =>
  PAID_PROVIDER_KEYS.has(name) || PAID_PROVIDER_KEY_PATTERN.test(name);

const withActiveKeys = (env: Env): Env =>
  env.METERED_API_KEYS_ENABLED === "true"
    ? env
    : Object.fromEntries(Object.entries(env).filter(([name]) => !isPaidProviderKey(name)));

function deriveRoleSecretName(params: {
  readonly providerId: string;
  readonly role?: unknown;
  readonly authMode: AuthMode | undefined;
}): string | undefined {
  if (params.providerId !== "anthropic") return undefined;
  const role = readTrimmedString(params.role);
  if (role === "" || !ROLE_NAME_PATTERN.test(role)) return undefined;
  const prefix = role.toUpperCase().replaceAll("-", "_");
  return params.authMode === "metered-api-key"
    ? `${prefix}_CLAUDE_API_KEY`
    : `${prefix}_CLAUDE_CODE_OAUTH_TOKEN`;
}

interface AdapterCredentialSelection {
  readonly authMode: AuthMode | undefined;
  readonly envVar: string;
  readonly secretName: string;
  readonly roleAlternativeSecret?: string | undefined;
  readonly envOverlay: Readonly<Record<string, string | undefined>>;
  readonly envMapping: Readonly<Record<string, string>>;
}

function resolvePrimaryCredentialValue(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly targetEnv: string;
  readonly explicitEnv: string;
  readonly explicitSecret: string;
  readonly roleSecret: string | undefined;
  readonly defaultSecretName: string;
}): { readonly directValue: string; readonly resolvedValue: string; readonly secretName: string } {
  const directValue = String(params.env[params.targetEnv] ?? "");
  if (directValue.trim() !== "") {
    return {
      directValue,
      resolvedValue: directValue,
      secretName: params.explicitSecret || params.explicitEnv || params.defaultSecretName,
    };
  }
  const roleEnvValue =
    params.explicitEnv === "" && params.roleSecret !== undefined
      ? String(params.env[params.roleSecret] ?? "")
      : "";
  if (roleEnvValue.trim() !== "") {
    return {
      directValue,
      resolvedValue: roleEnvValue,
      secretName: params.explicitSecret || params.roleSecret || params.defaultSecretName,
    };
  }
  const byoValue = String(params.env.AGENT_CREDENTIAL ?? "");
  if (byoValue.trim() !== "") {
    return {
      directValue,
      resolvedValue: byoValue,
      secretName: params.explicitSecret || "AGENT_CREDENTIAL",
    };
  }
  return {
    directValue,
    resolvedValue: directValue,
    secretName: params.explicitSecret || params.explicitEnv || params.defaultSecretName,
  };
}

function resolveAdapterCredentialSelection(params: {
  readonly provider: string;
  readonly credentialKind?: unknown;
  readonly role?: unknown;
  readonly explicitEnvVar?: unknown;
  readonly explicitSecretName?: unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
}): AdapterCredentialSelection {
  const meta = getProviderMetadata(params.provider);
  const kind = String(params.credentialKind ?? "")
    .trim()
    .toLowerCase();
  const authMode = mapCredentialKindToAuthMode(params.credentialKind);
  const binding = resolveProviderCredentialBinding({
    provider: meta.id,
    ...(authMode === undefined ? {} : { authMode }),
  });
  const explicitEnv = readTrimmedString(params.explicitEnvVar);
  const explicitSecret = readTrimmedString(params.explicitSecretName);

  if (kind === "fallback") {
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

  const roleSecret = deriveRoleSecretName({
    providerId: meta.id,
    role: params.role,
    authMode,
  });

  const targetEnv = explicitEnv || binding.envVar;
  const { directValue, resolvedValue, secretName } = resolvePrimaryCredentialValue({
    env: params.env,
    targetEnv,
    explicitEnv,
    explicitSecret,
    roleSecret,
    defaultSecretName: binding.secretName,
  });
  const roleAlternativeSecret =
    explicitSecret === "" && explicitEnv === "" && roleSecret !== secretName
      ? roleSecret
      : undefined;
  const needsOverlay = targetEnv !== binding.envVar || resolvedValue !== directValue;
  return {
    authMode,
    envVar: binding.envVar,
    secretName,
    ...(roleAlternativeSecret === undefined ? {} : { roleAlternativeSecret }),
    envOverlay: needsOverlay ? { ...params.env, [binding.envVar]: resolvedValue } : params.env,
    envMapping: { [binding.envVar]: secretName },
  };
}

function isBlank(value: unknown): boolean {
  return String(value ?? "").trim() === "";
}

function lacksOnlyItsApiKey(params: {
  readonly providerId: string;
  readonly credentialKind?: unknown;
  readonly role?: unknown;
  readonly explicitEnvVar?: unknown;
  readonly explicitSecretName?: unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  const roleApiKey = deriveRoleSecretName({
    providerId: params.providerId,
    role: params.role,
    authMode: "metered-api-key",
  });
  const roleSubToken = deriveRoleSecretName({
    providerId: params.providerId,
    role: params.role,
    authMode: "oauth-secret",
  });
  const hasSubToken =
    !isBlank(params.env.CLAUDE_CODE_OAUTH_TOKEN) ||
    (roleSubToken !== undefined && !isBlank(params.env[roleSubToken]));
  return (
    params.providerId === "anthropic" &&
    mapCredentialKindToAuthMode(params.credentialKind) === "metered-api-key" &&
    isBlank(params.explicitEnvVar) &&
    isBlank(params.explicitSecretName) &&
    isBlank(params.env.ANTHROPIC_API_KEY) &&
    (roleApiKey === undefined || isBlank(params.env[roleApiKey])) &&
    isBlank(params.env.AGENT_CREDENTIAL) &&
    hasSubToken
  );
}

export async function loadAdapterCredential(params: {
  readonly providerId: string;
  readonly credentialKind?: unknown;
  readonly role?: unknown;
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
  const meta = getProviderMetadata(params.providerId);
  const env = withActiveKeys(params.env);
  if (
    meta.defaultAuthMode === "metered-api-key" &&
    params.env.METERED_API_KEYS_ENABLED !== "true"
  ) {
    return {
      ok: false,
      failureResult: formatAdapterResult({
        resultJson: {
          ok: false,
          providerId: params.providerId,
          code: "auth",
          message: `metered provider ${params.providerId} requires METERED_API_KEYS_ENABLED=true`,
        },
        outcome: "failure",
        failureClass: "auth",
        modelsUsed: params.model,
        credential: meta.meteredEnvVar,
      }),
    };
  }
  const usesSubscription = lacksOnlyItsApiKey({ ...params, env });
  const selection = resolveAdapterCredentialSelection({
    provider: params.providerId,
    credentialKind: usesSubscription ? "subscription" : params.credentialKind,
    role: params.role,
    explicitEnvVar: params.explicitEnvVar,
    explicitSecretName: params.explicitSecretName,
    env,
  });
  if (usesSubscription) {
    process.stderr.write(
      `::notice::CLAUDE_API_KEY was not passed or METERED_API_KEYS_ENABLED is not true, so this run uses the subscription token ${selection.secretName}\n`,
    );
  }
  let credential: AgentCredential | undefined;
  try {
    credential = await resolveRunnerCredentialValue({
      provider: params.providerId,
      ...(selection.authMode === undefined ? {} : { authMode: selection.authMode }),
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
    const expected =
      selection.roleAlternativeSecret === undefined
        ? selection.secretName
        : `${selection.secretName} (or ${selection.roleAlternativeSecret})`;
    return {
      ok: false,
      failureResult: formatAdapterResult({
        resultJson: {
          ok: false,
          providerId: params.providerId,
          code: "auth",
          message: `missing required credential ${expected} for ${params.providerId} adapter`,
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
