import process from "node:process";

import type { AgentCredential, HarnessId, ProviderId } from "#automation-core";
import {
  getHarnessDriver,
  getProviderMetadata,
  type HarnessDriver,
  type ProviderMetadata,
} from "#automation-core/agent-execution";
import { activeBreaker, resolveEffectiveSwitches } from "#automation-core/config";
import {
  DEFAULT_MODEL_LEVEL,
  SecurityGuardError,
  TOOL_PROFILES,
  type ToolProfile,
} from "#automation-core/types";

import { loadAdapterCredential } from "./adapter-credential.ts";
import { parseModelLevel, toStringArray } from "./adapter-payload.ts";
import type { CommandResult } from "./batch.ts";
import { readTrimmedString } from "./payload.ts";
import { MODEL_BY_LEVEL } from "./shared.ts";

const PROVIDER_AVAILABILITY_ENV: Readonly<Partial<Record<ProviderId, string>>> = Object.freeze({
  openai: "HAS_CODEX_CREDENTIAL",
  google: "HAS_GEMINI_CREDENTIAL",
});

const NON_CLAUDE_MODEL_PATTERN = /^(?:gpt-|o[134]-|codex-|gemini-)/iu;

function formatProviderFallbackNotice(fromProvider: ProviderId, fromHarness: HarnessId): string {
  return `::notice::Configured provider "${fromProvider}" (harness "${fromHarness}") has no active credential available; falling back to "anthropic" (harness "claude-code") for $0 spend safety.\n`;
}

function isClaudeFallbackPermitted(
  allowedHarnesses: readonly HarnessId[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (!allowedHarnesses.includes("claude-code")) {
    return false;
  }
  return activeBreaker("anthropic", resolveEffectiveSwitches(env)) === undefined;
}

function normalizeClaudeModel(model: string, rawModelLevel: unknown): string {
  const trimmed = model.trim();
  if (trimmed !== "" && !NON_CLAUDE_MODEL_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return MODEL_BY_LEVEL[parseModelLevel(rawModelLevel)];
}

export function resolveToolConstraints(payload: Readonly<Record<string, unknown>>): {
  readonly tools: readonly string[] | undefined;
  readonly allowedTools: readonly string[];
  readonly disallowedTools: readonly string[] | undefined;
  readonly toolProfile: ToolProfile | undefined;
} {
  const toolProfile = parseToolProfile(payload.toolProfile);
  if (toolProfile !== undefined) {
    return { tools: undefined, allowedTools: [], disallowedTools: undefined, toolProfile };
  }
  const tools = toStringArray(payload.tools);
  const disallowedTools = toStringArray(payload.disallowedTools);
  return {
    tools: tools.length > 0 ? tools : undefined,
    allowedTools: toStringArray(payload.allowedTools),
    disallowedTools: disallowedTools.length > 0 ? disallowedTools : undefined,
    toolProfile: undefined,
  };
}

export function enforcesAdHocReadBoundary(harness: string, stage: string): boolean {
  return harness === "claude-code" && (stage === "ad-hoc" || stage === "ad-hoc-draft");
}

export function parseToolProfile(rawProfile: unknown): ToolProfile | undefined {
  if (rawProfile === undefined || rawProfile === null) return undefined;
  if (typeof rawProfile !== "string") {
    throw new SecurityGuardError(
      "INVALID_TOOL_PROFILE",
      `toolProfile must be one of ${TOOL_PROFILES.join(", ")} (got ${JSON.stringify(rawProfile)})`,
    );
  }
  const trimmed = rawProfile.trim();
  if (trimmed === "") return undefined;
  const matched = TOOL_PROFILES.find((profile) => profile === trimmed);
  if (matched === undefined) {
    throw new SecurityGuardError(
      "INVALID_TOOL_PROFILE",
      `unknown toolProfile ${JSON.stringify(rawProfile)}; allowed: ${TOOL_PROFILES.join(", ")}`,
    );
  }
  return matched;
}

interface ProviderFallbackDecision {
  readonly providerId: ProviderId;
  readonly harness: HarnessId;
  readonly fallbackFromProvider: ProviderId;
}

function resolveProviderFallbackFromAvailability(params: {
  readonly providerId: ProviderId;
  readonly harness: HarnessId;
  readonly allowedHarnesses: readonly HarnessId[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): ProviderFallbackDecision | undefined {
  const availabilityVar = PROVIDER_AVAILABILITY_ENV[params.providerId];
  if (availabilityVar === undefined || params.env[availabilityVar] !== "false") {
    return undefined;
  }
  if (params.env.HAS_CLAUDE_FALLBACK_CREDENTIAL !== "true") {
    return undefined;
  }
  if (!isClaudeFallbackPermitted(params.allowedHarnesses, params.env)) {
    return undefined;
  }
  process.stderr.write(formatProviderFallbackNotice(params.providerId, params.harness));
  return Object.freeze({
    providerId: "anthropic",
    harness: "claude-code",
    fallbackFromProvider: params.providerId,
  });
}

export function buildResolvedAdapterResult(params: {
  readonly meta: ProviderMetadata;
  readonly harness: HarnessId;
  readonly allowedHarnesses: readonly HarnessId[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): CommandResult {
  const fallback = resolveProviderFallbackFromAvailability({
    providerId: params.meta.id,
    harness: params.harness,
    allowedHarnesses: params.allowedHarnesses,
    env: params.env,
  });
  const effectiveMeta =
    fallback === undefined ? params.meta : getProviderMetadata(fallback.providerId);
  const effectiveHarness = fallback === undefined ? params.harness : fallback.harness;
  const fallbackModel = MODEL_BY_LEVEL[DEFAULT_MODEL_LEVEL];
  const resolved = {
    providerId: effectiveMeta.id,
    harness: effectiveHarness,
    credentialEnvVar: effectiveMeta.defaultEnvVar,
    ...(fallback === undefined
      ? {}
      : {
          providerFallbackApplied: true,
          fallbackFromProvider: fallback.fallbackFromProvider,
          model: fallbackModel,
        }),
  };
  return {
    outputs: {
      "result-json": JSON.stringify(resolved),
      provider: String(resolved.providerId),
      harness: String(resolved.harness),
      "provider-credential-env": String(resolved.credentialEnvVar),
      ...(fallback === undefined
        ? {}
        : {
            "provider-fallback-applied": "true",
            "fallback-from-provider": fallback.fallbackFromProvider,
            model: fallbackModel,
          }),
    },
    summaryMarkdown: "",
  };
}

export async function loadCredentialWithProviderFallback(params: {
  readonly provider: ProviderMetadata;
  readonly driver: HarnessDriver;
  readonly allowedHarnesses: readonly HarnessId[];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly model: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<
  | {
      readonly ok: true;
      readonly provider: ProviderMetadata;
      readonly driver: HarnessDriver;
      readonly credential: AgentCredential;
      readonly secretName: string;
      readonly model: string;
      readonly fallbackApplied: boolean;
    }
  | { readonly ok: false; readonly failureResult: CommandResult }
> {
  const loaded = await loadAdapterCredential({
    providerId: params.provider.id,
    credentialKind: params.payload.credentialKind,
    role: params.payload.role,
    explicitEnvVar: params.payload.credentialEnvVar,
    explicitSecretName: params.payload.secretName,
    model: params.model,
    env: params.env,
  });
  if (loaded.ok) {
    const effectiveModel =
      params.driver.id === "claude-code" &&
      readTrimmedString(params.payload.credentialKind).toLowerCase() === "fallback"
        ? normalizeClaudeModel(
            params.model,
            params.payload.modelLevel ?? params.payload.capabilityTier,
          )
        : params.model;
    return {
      ok: true,
      provider: params.provider,
      driver: params.driver,
      credential: loaded.credential,
      secretName: loaded.secretName,
      model: effectiveModel,
      fallbackApplied: false,
    };
  }
  const canFallback =
    params.provider.id !== "anthropic" &&
    readTrimmedString(params.payload.credentialEnvVar) === "" &&
    readTrimmedString(params.payload.secretName) === "" &&
    readTrimmedString(params.payload.credentialKind).toLowerCase() !== "fallback" &&
    isClaudeFallbackPermitted(params.allowedHarnesses, params.env);
  if (!canFallback) {
    return loaded;
  }
  const { AGENT_CREDENTIAL: _stripByoForOtherProvider, ...claudeFallbackEnv } = params.env;
  const fallbackLoaded = await loadAdapterCredential({
    providerId: "anthropic",
    credentialKind: "subscription",
    role: params.payload.role,
    model: "",
    env: claudeFallbackEnv,
  });
  if (!fallbackLoaded.ok) {
    return loaded;
  }
  process.stderr.write(formatProviderFallbackNotice(params.provider.id, params.driver.id));
  const level = parseModelLevel(params.payload.modelLevel ?? params.payload.capabilityTier);
  return {
    ok: true,
    provider: getProviderMetadata("anthropic"),
    driver: getHarnessDriver("claude-code"),
    credential: fallbackLoaded.credential,
    secretName: fallbackLoaded.secretName,
    model: MODEL_BY_LEVEL[level],
    fallbackApplied: true,
  };
}
