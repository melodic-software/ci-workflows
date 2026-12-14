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
  const explicitEnv =
    typeof params.explicitEnvVar === "string" &&
    params.explicitEnvVar.trim() !== ""
      ? params.explicitEnvVar.trim()
      : "";
  const explicitSecret =
    typeof params.explicitSecretName === "string" &&
    params.explicitSecretName.trim() !== ""
      ? params.explicitSecretName.trim()
      : "";

  if (isFallback && meta.id === "anthropic") {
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
  const customValue =
    meta.id === "custom-command"
      ? String(params.env.CUSTOM_AGENT_TOKEN ?? "")
      : "";

  let resolvedValue = directValue;
  let secretName = explicitSecret || binding.secretName;
  if (resolvedValue.trim() === "" && byoValue.trim() !== "") {
    resolvedValue = byoValue;
    secretName = explicitSecret || "AGENT_CREDENTIAL";
  } else if (resolvedValue.trim() === "" && customValue.trim() !== "") {
    resolvedValue = customValue;
    secretName = explicitSecret || "CUSTOM_AGENT_TOKEN";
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

export async function loadAdapterCredential(params: {
  readonly providerId: string;
  readonly defaultAuthMode: AuthMode;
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
  const selection = resolveAdapterCredentialSelection({
    provider: params.providerId,
    credentialKind: params.credentialKind,
    explicitEnvVar: params.explicitEnvVar,
    explicitSecretName: params.explicitSecretName,
    env: params.env,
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

  if (
    params.defaultAuthMode !== "self-hosted-none" &&
    (credential === undefined || credential.value.trim() === "")
  ) {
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
    credential: credential ?? {
      provider: "env",
      authMode: "self-hosted-none",
      envVar: selection.envVar,
      secretName: selection.secretName,
      value: "",
    },
  };
}
