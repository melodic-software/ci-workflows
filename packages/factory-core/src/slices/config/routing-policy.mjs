/**
 * Pure-JS capability-tier routing policy aligned with `plugins/multi-agent`
 * (`resolve-roles.sh spec`, `plugins/multi-agent/reference/routing-rubric.md`,
 * and `plugins/multi-agent/reference/vendors.md` Rule 1).
 * Zero filesystem, process, or network imports.
 */

import {
  AGENT_PROVIDER_IDS,
  GEMINI_MODEL_PATTERN,
  isClaudeModelIdentifier,
  OPENAI_MODEL_PATTERN,
  PROVIDER_TIER_ROUTING,
} from "../../shared/constants.mjs";
import {
  applyVerifierRoutingPolicy,
  CAPABILITY_TIER_RANK,
  CAPABILITY_TIERS,
  DEFAULT_CLAUDE_STAGE_MODELS,
  findRoutingPolicyViolations,
  isForbiddenHaikuModel,
  promoteStaleVerifiers,
  resolveClaudeCapabilityTier,
} from "./verifier-policy.mjs";

/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").StageRoutingConfig} StageRoutingConfig */

export {
  applyVerifierRoutingPolicy,
  CAPABILITY_TIER_RANK,
  CAPABILITY_TIERS,
  DEFAULT_CLAUDE_STAGE_MODELS,
  findRoutingPolicyViolations,
  isClaudeModelIdentifier,
  isForbiddenHaikuModel,
  PROVIDER_TIER_ROUTING,
  promoteStaleVerifiers,
  resolveClaudeCapabilityTier,
};

export const ROUTING_RUBRIC_REF =
  "plugins/multi-agent/reference/routing-rubric.md";

/** @type {Readonly<{ workerStart: "medium"; onFailure: "high" }>} */
export const EFFORT_ESCALATION = Object.freeze({
  workerStart: /** @type {const} */ ("medium"),
  onFailure: /** @type {const} */ ("high"),
});

/**
 * Validate that an explicit `model` identifier is permitted for `adapter` (zero Haiku,
 * zero Claude alias leaks to non-Claude adapters, zero cross-vendor model mismatches).
 * Returns an error message or `null` when valid.
 * @param {AgentProviderId} adapter
 * @param {string} model
 * @param {string} fieldLabel
 * @returns {string | null}
 */
export function validateAdapterModelCompatibility(adapter, model, fieldLabel) {
  const normalized = model.trim();
  if (normalized === "") {
    return `${fieldLabel} must be a non-empty string`;
  }
  if (isForbiddenHaikuModel(normalized)) {
    return `${fieldLabel} "${model}" is forbidden: haiku is disallowed (see ${ROUTING_RUBRIC_REF})`;
  }
  if (!Object.hasOwn(PROVIDER_TIER_ROUTING, adapter)) {
    return `${fieldLabel} references unsupported adapter "${String(adapter)}"`;
  }

  const isClaudeAdapter = adapter === AGENT_PROVIDER_IDS.CLAUDE;
  const isCodexAdapter = adapter === AGENT_PROVIDER_IDS.CODEX;
  const isGeminiAdapter = adapter === AGENT_PROVIDER_IDS.GEMINI;
  const isClaudeModel = isClaudeModelIdentifier(normalized);
  const isOpenAiModel = OPENAI_MODEL_PATTERN.test(normalized);
  const isGeminiModel = GEMINI_MODEL_PATTERN.test(normalized);

  if (!isClaudeAdapter && isClaudeModel) {
    return `${fieldLabel} "${model}" is a Claude alias/model and cannot be used with adapter "${adapter}": omit model for the adapter's default or pass a vendor-native model ID`;
  }
  if (isClaudeAdapter && (isOpenAiModel || isGeminiModel)) {
    return `${fieldLabel} "${model}" targets another vendor and cannot be used with adapter "${adapter}"`;
  }
  if (isCodexAdapter && isGeminiModel) {
    return `${fieldLabel} "${model}" is a Gemini model and cannot be used with adapter "${adapter}"`;
  }
  if (isGeminiAdapter && isOpenAiModel) {
    return `${fieldLabel} "${model}" is an OpenAI/Codex model and cannot be used with adapter "${adapter}"`;
  }
  return null;
}

/**
 * Resolve a capability tier (`frontier`, `strong`, `fast`) into vendor-appropriate
 * `model`, `dispatchModel`, and `effort` values from `PROVIDER_TIER_ROUTING`.
 * @param {{
 *   readonly adapter: AgentProviderId;
 *   readonly tier: "fast" | "strong" | "frontier";
 *   readonly explicitModel?: string | undefined;
 *   readonly defaultEffort?: string | undefined;
 *   readonly explicitEffort?: string | undefined;
 *   readonly dispatch?: boolean | undefined;
 * }} params
 * @returns {{
 *   readonly adapter: AgentProviderId;
 *   readonly tier: "fast" | "strong" | "frontier";
 *   readonly model: string;
 *   readonly dispatchModel: string;
 *   readonly effort: string;
 *   readonly supportsEffortFlag: boolean;
 * }}
 */
export function resolveTierForAdapter(params) {
  const {
    adapter,
    tier,
    explicitModel,
    defaultEffort,
    explicitEffort,
    dispatch = false,
  } = params;
  if (!Object.hasOwn(PROVIDER_TIER_ROUTING, adapter)) {
    throw new RangeError(
      `unsupported adapter "${String(adapter)}" for capability-tier resolution`,
    );
  }
  if (!Object.hasOwn(CAPABILITY_TIER_RANK, tier)) {
    throw new RangeError(
      `unsupported capability tier "${String(tier)}" (expected fast, strong, or frontier)`,
    );
  }
  const routing = PROVIDER_TIER_ROUTING[adapter];
  const hasExplicitModel =
    typeof explicitModel === "string" && explicitModel.trim() !== "";

  let model;
  let dispatchModel;
  if (hasExplicitModel) {
    const trimmedModel = explicitModel.trim();
    const compatError = validateAdapterModelCompatibility(
      adapter,
      trimmedModel,
      `adapter "${adapter}" model`,
    );
    if (compatError !== null) {
      throw new RangeError(compatError);
    }
    model = trimmedModel;
    dispatchModel = trimmedModel;
  } else {
    const defaultTierModel = routing.tierModels[tier];
    const defaultDispatchModel = routing.dispatchTierModels[tier];
    model = dispatch ? defaultDispatchModel : defaultTierModel;
    dispatchModel = defaultDispatchModel;
  }

  let effort = "";
  if (routing.supportsEffortFlag) {
    const hasExplicitEffort =
      typeof explicitEffort === "string" && explicitEffort.trim() !== "";
    const hasDefaultEffort =
      typeof defaultEffort === "string" && defaultEffort.trim() !== "";
    effort = hasExplicitEffort
      ? explicitEffort.trim()
      : hasDefaultEffort
        ? defaultEffort.trim()
        : "";
  }

  return Object.freeze({
    adapter,
    tier,
    model,
    dispatchModel,
    effort,
    supportsEffortFlag: routing.supportsEffortFlag,
  });
}

/**
 * Validate `model` (non-empty string, zero Haiku, adapter-compatible) and `escalateOn`
 * (non-empty string array) on one stage routing entry, returning an error message or `null`.
 * @param {string} stageName
 * @param {Record<string, unknown>} stageCfg
 * @param {AgentProviderId} [effectiveAdapter]
 * @returns {string | null}
 */
export function validateStageModelAndEscalation(
  stageName,
  stageCfg,
  effectiveAdapter = AGENT_PROVIDER_IDS.CLAUDE,
) {
  if (stageCfg.model !== undefined) {
    const fieldLabel = `routing.stages.${stageName}.model`;
    if (typeof stageCfg.model !== "string" || stageCfg.model.trim() === "") {
      return `${fieldLabel} must be a non-empty string`;
    }
    const compatError = validateAdapterModelCompatibility(
      effectiveAdapter,
      stageCfg.model,
      fieldLabel,
    );
    if (compatError !== null) {
      return compatError;
    }
  }
  if (
    stageCfg.escalateOn !== undefined &&
    (!Array.isArray(stageCfg.escalateOn) ||
      stageCfg.escalateOn.some(
        (item) => typeof item !== "string" || item.trim() === "",
      ))
  ) {
    return `routing.stages.${stageName}.escalateOn must be an array of non-empty strings`;
  }
  return null;
}
