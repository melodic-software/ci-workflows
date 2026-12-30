import process from "node:process";

import type { AgentCredential, HarnessId, ProviderId } from "#automation-core";
import {
  getHarnessDriver,
  getProviderMetadata,
  type HarnessDriver,
  type ProviderMetadata,
  selectPartitionFallback,
} from "#automation-core/agent-execution";
import {
  activeKillSwitch,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_STAGE_ROUTING,
  resolveEffectiveSwitches,
  resolveModelLevelForAdapter,
} from "#automation-core/config";
import {
  DEFAULT_MODEL_LEVEL,
  HARNESS_IDS,
  SecurityGuardError,
  TOOL_PROFILES,
  type ToolProfile,
} from "#automation-core/types";

import { loadAdapterCredential } from "./adapter-credential.ts";
import {
  parseModelLevel,
  parsePluginDirs,
  parseStrictBoolean,
  toStringArray,
} from "./adapter-payload.ts";
import type { CommandResult } from "./batch.ts";
import { readTrimmedString } from "./payload.ts";
import { MODEL_BY_LEVEL, MODELS_BY_HARNESS } from "./shared.ts";

const PROVIDER_AVAILABILITY_ENV: Readonly<Partial<Record<ProviderId, string>>> = Object.freeze({
  openai: "HAS_CODEX_CREDENTIAL",
  google: "HAS_GEMINI_CREDENTIAL",
});

const CLAUDE_MODEL_PATTERN = /^(?:haiku|sonnet|opus|best|claude-)/iu;

const VALID_HARNESS_SET = new Set<string>(HARNESS_IDS);

function formatProviderFallbackNotice(fromProvider: ProviderId, fromHarness: HarnessId): string {
  return `::notice::Configured provider "${fromProvider}" (harness "${fromHarness}") has no active credential available; falling back to "anthropic" (harness "claude-code") for $0 spend safety.\n`;
}

export function parseAllowedHarnesses(
  raw: unknown,
  fallback: readonly HarnessId[],
): readonly HarnessId[] {
  if (raw === undefined || raw === null) return fallback;
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return fallback;
    try {
      candidate = JSON.parse(trimmed) as unknown;
    } catch {
      throw new SecurityGuardError(
        "INVALID_ALLOWED_HARNESSES",
        "allowedHarnesses must be a valid JSON array of harness identifiers",
      );
    }
  }
  if (!Array.isArray(candidate) || candidate.length === 0) {
    throw new SecurityGuardError(
      "INVALID_ALLOWED_HARNESSES",
      "allowedHarnesses must be a non-empty array of harness identifiers",
    );
  }
  const validated: HarnessId[] = [];
  for (const item of candidate) {
    if (typeof item !== "string" || !VALID_HARNESS_SET.has(item.trim())) {
      throw new SecurityGuardError(
        "INVALID_ALLOWED_HARNESSES",
        `unknown allowedHarnesses entry ${JSON.stringify(item)}; allowed: ${HARNESS_IDS.join(", ")}`,
      );
    }
    validated.push(item.trim() as HarnessId);
  }
  return Object.freeze([...new Set(validated)]);
}

function isClaudeFallbackPermitted(
  allowedHarnesses: readonly HarnessId[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (!allowedHarnesses.includes("claude-code")) {
    return false;
  }
  return activeKillSwitch("anthropic", resolveEffectiveSwitches(env)) === undefined;
}

function assertProviderEnabled(
  provider: ProviderId,
  env: Readonly<Record<string, string | undefined>>,
): void {
  const killSwitch = activeKillSwitch(provider, resolveEffectiveSwitches(env));
  if (killSwitch !== undefined) {
    throw new SecurityGuardError(
      "PROVIDER_DISABLED",
      `provider "${provider}" is disabled by kill switch ${killSwitch}`,
    );
  }
}

function normalizeClaudeModel(model: string, rawModelLevel: unknown): string {
  const trimmed = model.trim();
  if (trimmed !== "" && CLAUDE_MODEL_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return MODEL_BY_LEVEL[parseModelLevel(rawModelLevel)];
}

export function resolvePartitionFallback(params: {
  readonly stage: string;
  readonly primary: string;
  readonly metered: boolean;
  readonly options: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string | undefined>>;
}) {
  const { options, env, stage } = params;
  const defaults = DEFAULT_AUTOMATION_CONFIG.execution;
  const primary = params.primary || options.provider || options.harness || defaults.defaultHarness;
  const allowedHarnesses = parseAllowedHarnesses(options["allowed-harnesses"], defaults.harnesses);
  const profile = parseToolProfile(options["tool-profile"]);
  const canUseProfile = profile
    ? profile !== "readonly-verify" && profile !== "readonly-research"
    : !options.tools && !options["allowed-tools"] && !options["disallowed-tools"];
  const toolsToInstall = options["tools-to-install"];
  const selected = selectPartitionFallback({
    primary,
    allowedHarnesses,
    switches: resolveEffectiveSwitches(env),
    meteredAvailability: {
      google:
        params.metered &&
        env.HAS_GEMINI_KEY === "true" &&
        canUseProfile &&
        !parseStrictBoolean(options["block-outside-reads"], "block-outside-reads") &&
        parsePluginDirs(options["plugin-dirs"]).length === 0 &&
        (!toolsToInstall || toolsToInstall === "[]"),
    },
  });
  if (!selected) return undefined;
  const { defaultHarness } = getProviderMetadata(selected.provider);
  const level = resolveModelLevelForAdapter(
    parseModelLevel(options["model-level"]),
    DEFAULT_STAGE_ROUTING[stage]?.profile?.capabilityTier ?? DEFAULT_MODEL_LEVEL,
  );
  const configured = options.provider || options.harness || primary;
  const sameProvider = getProviderMetadata(configured).id === selected.provider;
  const model =
    (sameProvider && options.model?.trim()) || MODELS_BY_HARNESS[defaultHarness]?.[level];
  if (!model) return undefined;
  return {
    ...selected,
    model,
    toolProfile: profile || (selected.credentialKind === "api-key" ? "readonly-inspect" : ""),
  };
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
  const allowedTools = toStringArray(payload.allowedTools);
  const disallowedTools = toStringArray(payload.disallowedTools);
  const isSingleShotNoTools =
    Array.isArray(payload.tools) && payload.tools.length === 0 && allowedTools.length === 0;
  return {
    tools: isSingleShotNoTools ? [] : tools.length > 0 ? tools : undefined,
    allowedTools,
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
  readonly stageKey: string;
  readonly rawAllowedHarnesses: unknown;
  readonly fallbackHarnesses: readonly HarnessId[];
  readonly env: Readonly<Record<string, string | undefined>>;
}): CommandResult {
  const allowedHarnesses = parseAllowedHarnesses(
    params.rawAllowedHarnesses ?? params.env.AUTOMATION_ALLOWED_HARNESSES,
    params.fallbackHarnesses,
  );
  if (!allowedHarnesses.includes(params.harness)) {
    throw new SecurityGuardError(
      "HARNESS_NOT_PERMITTED",
      `harness "${params.harness}" is not enabled in execution.harnesses for stage "${params.stageKey}"`,
    );
  }
  assertProviderEnabled(params.meta.id, params.env);
  const fallback = resolveProviderFallbackFromAvailability({
    providerId: params.meta.id,
    harness: params.harness,
    allowedHarnesses,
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
  assertProviderEnabled(params.provider.id, params.env);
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
