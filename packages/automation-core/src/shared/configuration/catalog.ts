import {
  MODEL_CATALOG_ENTRIES,
  MODEL_CATALOG_UPDATED_AT,
} from "./catalog-data.ts";
import type {
  CapabilityTier,
  EffortLevel,
  HarnessId,
  ProviderId,
} from "./types.ts";

export interface CatalogModelEntry {
  readonly id: string;
  readonly provider: ProviderId;
  readonly tier: CapabilityTier;
  readonly supportsEffort: boolean;
  readonly defaultMaxContextTokens: number;
}

export const CAPABILITY_TIERS: readonly CapabilityTier[] = [
  "frontier",
  "balanced",
  "fast",
];

export const DEFAULT_CAPABILITY_TIER: CapabilityTier = "balanced";

export const CAPABILITY_TIER_RANK: Readonly<Record<CapabilityTier, number>> = {
  fast: 1,
  balanced: 2,
  frontier: 3,
};

export const EFFORT_ESCALATION: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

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

export { MODEL_CATALOG_UPDATED_AT };

export const MODEL_CATALOG: readonly CatalogModelEntry[] =
  MODEL_CATALOG_ENTRIES;

/**
 * Parse a capability tier token strictly against canonical `"frontier" | "balanced" | "fast"`,
 * mapping legacy aliases `"strong"`/`"standard"` during Wave 1-2 migration.
 */
export function normalizeCapabilityTier(
  tier: string,
): CapabilityTier | undefined {
  if (tier === "frontier" || tier === "balanced" || tier === "fast") {
    return tier;
  }
  if (tier === "strong") {
    return "frontier";
  }
  if (tier === "standard") {
    return "balanced";
  }
  return undefined;
}

/** Promote a capability tier by one step along `fast -> balanced -> frontier`. */
export function promoteCapabilityTier(tier: CapabilityTier): CapabilityTier {
  switch (tier) {
    case "fast":
      return "balanced";
    case "balanced":
    case "frontier":
      return "frontier";
  }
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

export interface ResolveCatalogModelOptions {
  readonly modelId?: string;
  readonly tier?: CapabilityTier;
  readonly provider?: ProviderId;
  readonly harness?: HarnessId;
}

/** Find a catalog model matching an explicit model ID or `(tier, provider)` pair. */
export function resolveCatalogModel(
  options: ResolveCatalogModelOptions,
  catalog: readonly CatalogModelEntry[] = MODEL_CATALOG,
): CatalogModelEntry | undefined {
  if (options.modelId !== undefined && options.modelId.trim().length > 0) {
    const exact = catalog.find((entry) => entry.id === options.modelId);
    if (exact !== undefined) {
      return exact;
    }
  }
  const resolvedProvider =
    options.provider ??
    (options.harness === undefined
      ? undefined
      : HARNESS_PROVIDER_MAP[options.harness]);
  const tier = options.tier ?? DEFAULT_CAPABILITY_TIER;
  if (resolvedProvider !== undefined) {
    const exactPair = catalog.find(
      (entry) => entry.provider === resolvedProvider && entry.tier === tier,
    );
    if (exactPair !== undefined) {
      return exactPair;
    }
  }
  return (
    catalog.find((entry) => entry.tier === tier) ??
    catalog.find((entry) => entry.tier === DEFAULT_CAPABILITY_TIER)
  );
}

/** Resolve a catalog model or throw when no catalog entry matches. */
export function requireCatalogModel(
  options: ResolveCatalogModelOptions,
  catalog: readonly CatalogModelEntry[] = MODEL_CATALOG,
): CatalogModelEntry {
  const entry = resolveCatalogModel(options, catalog);
  if (entry === undefined) {
    throw new Error(`No catalog model matched ${JSON.stringify(options)}`);
  }
  return entry;
}
