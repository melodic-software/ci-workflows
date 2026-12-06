/**
 * Pure-JS capability-tier routing policy aligned with `plugins/multi-agent`
 * (`resolve-roles.sh spec` and `plugins/multi-agent/reference/routing-rubric.md`).
 * Zero filesystem, process, or network imports.
 */

/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").StageRoutingConfig} StageRoutingConfig */

export const ROUTING_RUBRIC_REF =
  "plugins/multi-agent/reference/routing-rubric.md";

/** @type {Readonly<{ frontier: "best"; strong: "opus"; fast: "sonnet" }>} */
export const CAPABILITY_TIERS = Object.freeze({
  frontier: /** @type {const} */ ("best"),
  strong: /** @type {const} */ ("opus"),
  fast: /** @type {const} */ ("sonnet"),
});

/** @type {Readonly<Record<"fast" | "strong" | "frontier", number>>} */
export const CAPABILITY_TIER_RANK = Object.freeze({
  fast: 1,
  strong: 2,
  frontier: 3,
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

const HAIKU_MODEL_PATTERN = /(?:^|[-_./:])haiku(?:$|[-_./:[\]0-9])/iu;
const FRONTIER_MODEL_PATTERN =
  /^(?:best|fable)(?:\[[^\]]+\])?$|(?:^|[-_./:])fable(?:$|[-_./:[\]0-9])/iu;
const STRONG_MODEL_PATTERN =
  /^opus(?:plan|\[[^\]]+\])?$|(?:^|[-_./:])opus(?:$|[-_./:[\]0-9])/iu;
const FAST_MODEL_PATTERN =
  /^sonnet(?:\[[^\]]+\])?$|(?:^|[-_./:])sonnet(?:$|[-_./:[\]0-9])/iu;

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
  if (FRONTIER_MODEL_PATTERN.test(normalized)) return "frontier";
  if (STRONG_MODEL_PATTERN.test(normalized)) return "strong";
  if (FAST_MODEL_PATTERN.test(normalized)) return "fast";
  return null;
}

/**
 * Validate `model` (non-empty string, zero Haiku) and `escalateOn` (non-empty string array)
 * on one stage routing entry, returning an error message or `null` when valid.
 * @param {string} stageName
 * @param {Record<string, unknown>} stageCfg
 * @returns {string | null}
 */
export function validateStageModelAndEscalation(stageName, stageCfg) {
  if (stageCfg.model !== undefined) {
    if (typeof stageCfg.model !== "string" || stageCfg.model.trim() === "") {
      return `routing.stages.${stageName}.model must be a non-empty string`;
    }
    if (isForbiddenHaikuModel(stageCfg.model)) {
      return `routing.stages.${stageName}.model "${stageCfg.model}" is forbidden: haiku is disallowed (see ${ROUTING_RUBRIC_REF})`;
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
  const workModel =
    workCfg?.model ??
    (workAdapter === "claude" ? DEFAULT_CLAUDE_STAGE_MODELS.work : undefined);
  const workTier =
    workAdapter === "claude" && typeof workModel === "string"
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
    if (verifierAdapter !== "claude") {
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
