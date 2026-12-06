/**
 * Pure-JS capability-tier routing policy aligned with `plugins/multi-agent`
 * (`resolve-roles.sh spec`, `plugins/multi-agent/reference/routing-rubric.md`,
 * and `plugins/multi-agent/reference/vendors.md` Rule 1).
 * Zero filesystem, process, or network imports.
 */

import {
  AGENT_PROVIDER_IDS,
  CAPABILITY_TIER_NAMES,
  FAST_MODEL_PATTERN,
  FRONTIER_MODEL_PATTERN,
  GEMINI_MODEL_PATTERN,
  HAIKU_MODEL_PATTERN,
  isClaudeModelIdentifier,
  OPENAI_MODEL_PATTERN,
  PROVIDER_TIER_ROUTING,
  STRONG_MODEL_PATTERN,
} from "../../shared/constants.mjs";

/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").StageRoutingConfig} StageRoutingConfig */

export { isClaudeModelIdentifier, PROVIDER_TIER_ROUTING };

export const ROUTING_RUBRIC_REF =
  "plugins/multi-agent/reference/routing-rubric.md";

/** @type {Readonly<{ frontier: "best"; strong: "opus"; fast: "sonnet" }>} */
export const CAPABILITY_TIERS =
  PROVIDER_TIER_ROUTING[AGENT_PROVIDER_IDS.CLAUDE].tierModels;

/** @type {Readonly<Record<"fast" | "strong" | "frontier", number>>} */
export const CAPABILITY_TIER_RANK = Object.freeze({
  [CAPABILITY_TIER_NAMES.FAST]: 1,
  [CAPABILITY_TIER_NAMES.STRONG]: 2,
  [CAPABILITY_TIER_NAMES.FRONTIER]: 3,
});

/** @type {Readonly<{ workerStart: "medium"; onFailure: "high" }>} */
export const EFFORT_ESCALATION = Object.freeze({
  workerStart: /** @type {const} */ ("medium"),
  onFailure: /** @type {const} */ ("high"),
});

/** @type {Readonly<Record<string, string>>} */
export const DEFAULT_CLAUDE_STAGE_MODELS = Object.freeze({
  intake: CAPABILITY_TIERS.fast,
  dossier: CAPABILITY_TIERS.fast,
  work: CAPABILITY_TIERS.strong,
  "code-review": CAPABILITY_TIERS.strong,
  "security-review": CAPABILITY_TIERS.frontier,
  "spec-verify": CAPABILITY_TIERS.strong,
  unblock: CAPABILITY_TIERS.strong,
  sweep: CAPABILITY_TIERS.fast,
});

const VERIFIER_STAGES = Object.freeze([
  "code-review",
  "security-review",
  "spec-verify",
]);

/**
 * Return true when `model` names a forbidden Haiku alias or `claude-haiku-*` family model.
 * @param {string} model
 * @returns {boolean}
 */
export function isForbiddenHaikuModel(model) {
  return HAIKU_MODEL_PATTERN.test(model.trim());
}

/**
 * Resolve a Claude alias or model ID to its ordered capability tier, or `null` for
 * non-Claude / unrecognized model identifiers.
 * @param {string} model
 * @returns {"fast" | "strong" | "frontier" | null}
 */
export function resolveClaudeCapabilityTier(model) {
  const normalized = model.trim();
  if (normalized === "" || isForbiddenHaikuModel(normalized)) {
    return null;
  }
  if (FRONTIER_MODEL_PATTERN.test(normalized)) {
    return CAPABILITY_TIER_NAMES.FRONTIER;
  }
  if (STRONG_MODEL_PATTERN.test(normalized)) {
    return CAPABILITY_TIER_NAMES.STRONG;
  }
  if (FAST_MODEL_PATTERN.test(normalized)) {
    return CAPABILITY_TIER_NAMES.FAST;
  }
  return null;
}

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

/**
 * Enforce `verifier >= worker` and `security-review` frontier/strong tier floors
 * across Claude-routed stages.
 * @param {AgentProviderId} defaultAdapter
 * @param {Readonly<Record<string, StageRoutingConfig>>} stageConfigs
 * @param {Readonly<Record<string, { readonly enabled: boolean }>> | undefined} [stageToggles]
 * @returns {string[]}
 */
export function findRoutingPolicyViolations(
  defaultAdapter,
  stageConfigs,
  stageToggles = undefined,
) {
  /** @type {string[]} */
  const violations = [];

  const workCfg = stageConfigs.work;
  const workAdapter = workCfg?.adapter ?? defaultAdapter;
  const workIsClaude = workAdapter === AGENT_PROVIDER_IDS.CLAUDE;
  const workModel =
    workCfg?.model ??
    (workIsClaude ? DEFAULT_CLAUDE_STAGE_MODELS.work : undefined);
  const workTier =
    workIsClaude && typeof workModel === "string"
      ? resolveClaudeCapabilityTier(workModel)
      : null;

  for (const verifier of VERIFIER_STAGES) {
    const verifierCfg = stageConfigs[verifier];
    const explicitlyConfigured = verifierCfg !== undefined;
    const enabled =
      verifierCfg?.enabled ?? stageToggles?.[verifier]?.enabled ?? false;

    if (!explicitlyConfigured && !(enabled && workCfg?.model !== undefined)) {
      continue;
    }

    const verifierAdapter = verifierCfg?.adapter ?? defaultAdapter;
    if (verifierAdapter !== AGENT_PROVIDER_IDS.CLAUDE) {
      continue;
    }

    const verifierModel =
      verifierCfg?.model ?? DEFAULT_CLAUDE_STAGE_MODELS[verifier];
    if (typeof verifierModel !== "string") {
      continue;
    }

    const verifierTier = resolveClaudeCapabilityTier(verifierModel);
    if (verifierTier === null) {
      continue;
    }

    if (
      verifier === "security-review" &&
      CAPABILITY_TIER_RANK[verifierTier] < CAPABILITY_TIER_RANK.strong
    ) {
      violations.push(
        `routing.stages.security-review.model "${verifierModel}" (tier ${verifierTier}) violates security-review floor: requires frontier ("${CAPABILITY_TIERS.frontier}") or strong ("${CAPABILITY_TIERS.strong}") >= work`,
      );
      continue;
    }

    if (
      workTier !== null &&
      CAPABILITY_TIER_RANK[verifierTier] < CAPABILITY_TIER_RANK[workTier]
    ) {
      const sourceLabel = explicitlyConfigured
        ? `routing.stages.${verifier}.model "${verifierModel}"`
        : `default routing for enabled stage "${verifier}" ("${verifierModel}")`;
      violations.push(
        `${sourceLabel} (tier ${verifierTier}) is weaker than work "${workModel}" (tier ${workTier}): verifiers must satisfy verifier >= worker`,
      );
    }
  }

  return violations;
}
