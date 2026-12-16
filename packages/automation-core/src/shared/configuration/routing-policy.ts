import {
  CAPABILITY_TIER_RANK,
  DEFAULT_CAPABILITY_TIER,
  EFFORT_ESCALATION,
  MODEL_CATALOG,
} from "./catalog.ts";
import type { EffectiveSwitches } from "./switches.ts";
import type { Rejection, StageExecutionConfig } from "./types.ts";

/**
 * The variable of the provider's circuit breaker when it is on. The lanes set
 * no address for `openai-compatible`, so it calls OpenAI.
 */
export function activeBreaker(
  provider: string,
  switches: EffectiveSwitches,
): string | undefined {
  switch (provider) {
    case "anthropic":
      return switches.anthropicProviderDisabled
        ? "ANTHROPIC_PROVIDER_DISABLED"
        : undefined;
    case "openai":
    case "openai-compatible":
      return switches.openaiProviderDisabled
        ? "OPENAI_PROVIDER_DISABLED"
        : undefined;
    case "google":
      return switches.googleProviderDisabled
        ? "GOOGLE_PROVIDER_DISABLED"
        : undefined;
    default:
      return undefined;
  }
}

/** Validate stage model selection against catalog entries and provider kill switches. */
export function validateStageModel(
  stageId: string,
  stageConfig: StageExecutionConfig,
  switches: EffectiveSwitches,
  rejections: Rejection[],
): void {
  if (stageConfig.model === undefined) {
    return;
  }
  const catalogEntry = MODEL_CATALOG.find(
    (entry) => entry.id === stageConfig.model,
  );
  if (catalogEntry === undefined) {
    rejections.push({
      path: `stages.${stageId}.model`,
      message: `Unknown model "${stageConfig.model}" is not present in routing catalog`,
      code: "unknown-catalog-model",
    });
    return;
  }
  if (activeBreaker(catalogEntry.provider, switches) !== undefined) {
    rejections.push({
      path: `stages.${stageId}.model`,
      message: `Provider "${catalogEntry.provider}" for model "${catalogEntry.id}" is disabled by environment switch`,
      code: "disabled-provider-model",
    });
  }
}

/**
 * Validate stage effort and tier routing configuration constraints cleanly
 * (e.g., valid effort level and valid capability tier against rank table).
 */
export function validateStageEscalation(
  stageId: string,
  stageConfig: StageExecutionConfig,
  rejections: Rejection[],
): void {
  if (
    stageConfig.effort !== undefined &&
    !EFFORT_ESCALATION.includes(stageConfig.effort)
  ) {
    rejections.push({
      path: `stages.${stageId}.effort`,
      message: `Invalid effort "${stageConfig.effort}"`,
      code: "invalid-escalation-effort",
    });
  }
  const tier = stageConfig.profile?.capabilityTier ?? DEFAULT_CAPABILITY_TIER;
  if (!(tier in CAPABILITY_TIER_RANK)) {
    rejections.push({
      path: `stages.${stageId}.profile.capabilityTier`,
      message: `Invalid capability tier "${tier}"`,
      code: "invalid-escalation-tier",
    });
  }
  if (
    stageConfig.escalateOn !== undefined &&
    stageConfig.escalateOn.length === 0
  ) {
    rejections.push({
      path: `stages.${stageId}.escalateOn`,
      message: "escalateOn triggers list should omit empty arrays",
      code: "empty-escalation-triggers",
    });
  }
}
