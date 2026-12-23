import type {
  CapabilityTier,
  EffortLevel,
  HarnessId,
  ProviderId,
} from "./types.ts";

export const CAPABILITY_TIERS: readonly CapabilityTier[] = [
  "frontier",
  "strong",
  "balanced",
  "fast",
];

export const DEFAULT_CAPABILITY_TIER: CapabilityTier = "balanced";

export const CAPABILITY_TIER_RANK: Readonly<Record<CapabilityTier, number>> = {
  fast: 1,
  balanced: 2,
  strong: 3,
  frontier: 4,
};

export const EFFORT_ESCALATION: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

export function higherEffort(
  escalation: EffortLevel | undefined,
  effort: EffortLevel | undefined,
): EffortLevel | undefined {
  if (escalation === undefined || effort === undefined) return escalation;
  return EFFORT_ESCALATION.indexOf(effort) >
    EFFORT_ESCALATION.indexOf(escalation)
    ? effort
    : escalation;
}

export const PROVIDER_CREDENTIAL_ENV: Readonly<Record<ProviderId, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  ollama: "OLLAMA_API_KEY",
  vllm: "VLLM_API_KEY",
  "openai-compatible": "OPENAI_COMPATIBLE_API_KEY",
  "custom-command": "CUSTOM_AGENT_TOKEN",
};

export const HARNESS_PROVIDER_MAP: Readonly<Record<HarnessId, ProviderId>> = {
  "claude-code": "anthropic",
  "codex-cli": "openai",
  "gemini-cli": "google",
  opencode: "openai-compatible",
  "openai-compatible-http": "openai-compatible",
};

export const HARNESS_SET: ReadonlySet<HarnessId> = new Set(
  Object.keys(HARNESS_PROVIDER_MAP) as HarnessId[],
);

/** Parse a capability tier token, mapping the legacy alias `"standard"` to `"balanced"`. */
export function normalizeCapabilityTier(
  tier: string,
): CapabilityTier | undefined {
  return tier === "standard"
    ? "balanced"
    : CAPABILITY_TIERS.find((known) => known === tier);
}

/** Resolve preferred capability tier rank comparison cleanly without `"fast"` default fallback. */
export function resolveTierForAdapter(
  requestedTier: CapabilityTier,
  minimumTier: CapabilityTier = DEFAULT_CAPABILITY_TIER,
): CapabilityTier {
  const requestedRank = CAPABILITY_TIER_RANK[requestedTier];
  const minRank = CAPABILITY_TIER_RANK[minimumTier];
  return requestedRank >= minRank ? requestedTier : minimumTier;
}
