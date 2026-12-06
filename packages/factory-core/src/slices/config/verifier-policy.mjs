/**
 * Pure-JS verifier-tier policy checks and self-healing promotion for Claude-routed stages.
 * Zero filesystem, process, or network imports.
 */

import {
  AGENT_PROVIDER_IDS,
  CAPABILITY_TIER_NAMES,
  FAST_MODEL_PATTERN,
  FRONTIER_MODEL_PATTERN,
  HAIKU_MODEL_PATTERN,
  PROVIDER_TIER_ROUTING,
  STRONG_MODEL_PATTERN,
} from "../../shared/constants.mjs";

/** @typedef {import("../../shared/types.js").AgentProviderId} AgentProviderId */
/** @typedef {import("../../shared/types.js").StageRoutingConfig} StageRoutingConfig */

/** @type {Readonly<{ frontier: "best"; strong: "opus"; fast: "sonnet" }>} */
export const CAPABILITY_TIERS =
  PROVIDER_TIER_ROUTING[AGENT_PROVIDER_IDS.CLAUDE].tierModels;

/** @type {Readonly<Record<"fast" | "strong" | "frontier", number>>} */
export const CAPABILITY_TIER_RANK = Object.freeze({
  [CAPABILITY_TIER_NAMES.FAST]: 1,
  [CAPABILITY_TIER_NAMES.STRONG]: 2,
  [CAPABILITY_TIER_NAMES.FRONTIER]: 3,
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
 * Inspect Claude-routed verifier stages against `verifier >= worker` and
 * `security-review` strong/frontier floor rules.
 * @param {AgentProviderId} defaultAdapter
 * @param {Readonly<Record<string, StageRoutingConfig>>} stageConfigs
 * @param {Readonly<Record<string, { readonly enabled: boolean }>> | undefined} [stageToggles]
 */
function inspectVerifierStageViolations(
  defaultAdapter,
  stageConfigs,
  stageToggles = undefined,
) {
  /** @type {{ readonly stage: string; readonly fromModel: string; readonly fromTier: "fast" | "strong" | "frontier"; readonly toModel: string; readonly toTier: "fast" | "strong" | "frontier"; readonly violation: string }[]} */
  const issues = [];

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
      const targetTier =
        workTier !== null &&
        CAPABILITY_TIER_RANK[workTier] > CAPABILITY_TIER_RANK.strong
          ? workTier
          : CAPABILITY_TIER_NAMES.STRONG;
      const targetModel =
        workTier === targetTier && typeof workModel === "string"
          ? workModel
          : CAPABILITY_TIERS[targetTier];
      issues.push({
        stage: verifier,
        fromModel: verifierModel,
        fromTier: verifierTier,
        toModel: targetModel,
        toTier: targetTier,
        violation: `routing.stages.security-review.model "${verifierModel}" (tier ${verifierTier}) violates security-review floor: requires frontier ("${CAPABILITY_TIERS.frontier}") or strong ("${CAPABILITY_TIERS.strong}") >= work`,
      });
      continue;
    }

    if (
      workTier !== null &&
      CAPABILITY_TIER_RANK[verifierTier] < CAPABILITY_TIER_RANK[workTier]
    ) {
      const sourceLabel = explicitlyConfigured
        ? `routing.stages.${verifier}.model "${verifierModel}"`
        : `default routing for enabled stage "${verifier}" ("${verifierModel}")`;
      const targetModel =
        typeof workModel === "string" ? workModel : CAPABILITY_TIERS[workTier];
      issues.push({
        stage: verifier,
        fromModel: verifierModel,
        fromTier: verifierTier,
        toModel: targetModel,
        toTier: workTier,
        violation: `${sourceLabel} (tier ${verifierTier}) is weaker than work "${workModel}" (tier ${workTier}): verifiers must satisfy verifier >= worker`,
      });
    }
  }

  return issues;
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
  return inspectVerifierStageViolations(
    defaultAdapter,
    stageConfigs,
    stageToggles,
  ).map((item) => item.violation);
}

/**
 * Auto-promote stale Claude verifiers weaker than `work` (or below the
 * `security-review` floor) strictly upward so trusted base configs never deadlock PRs.
 * @param {AgentProviderId} defaultAdapter
 * @param {Readonly<Record<string, StageRoutingConfig>>} stageConfigs
 * @param {Readonly<Record<string, { readonly enabled: boolean }>> | undefined} [stageToggles]
 */
export function promoteStaleVerifiers(
  defaultAdapter,
  stageConfigs,
  stageToggles = undefined,
) {
  const issues = inspectVerifierStageViolations(
    defaultAdapter,
    stageConfigs,
    stageToggles,
  );
  if (issues.length === 0) {
    return Object.freeze({
      stages: stageConfigs,
      promotions: Object.freeze([]),
    });
  }
  /** @type {Record<string, StageRoutingConfig>} */
  const nextStages = { ...stageConfigs };
  const promotions = issues.map((item) => {
    const existing = nextStages[item.stage] ?? {};
    nextStages[item.stage] = Object.freeze({
      ...existing,
      model: item.toModel,
    });
    return Object.freeze({
      stage: item.stage,
      fromModel: item.fromModel,
      fromTier: item.fromTier,
      toModel: item.toModel,
      toTier: item.toTier,
      reason: item.violation,
    });
  });
  return Object.freeze({
    stages: Object.freeze(nextStages),
    promotions: Object.freeze(promotions),
  });
}

/**
 * Enforce or auto-promote verifier stage routing policy on parsed `routing.stages`.
 * @param {AgentProviderId} defaultAdapter
 * @param {Readonly<Record<string, StageRoutingConfig>>} stageConfigs
 * @param {Readonly<Record<string, { readonly enabled: boolean }>> | undefined} stageToggles
 * @param {{ readonly promoteStaleVerifiers?: boolean; readonly onVerifierPromotion?: (promotion: any) => void }} [options]
 * @returns {{ readonly stages: Readonly<Record<string, StageRoutingConfig>>; readonly violations: string[] }}
 */
export function applyVerifierRoutingPolicy(
  defaultAdapter,
  stageConfigs,
  stageToggles,
  options = {},
) {
  let effectiveStages = stageConfigs;
  if (options.promoteStaleVerifiers === true) {
    const promoted = promoteStaleVerifiers(
      defaultAdapter,
      stageConfigs,
      stageToggles,
    );
    effectiveStages = promoted.stages;
    if (typeof options.onVerifierPromotion === "function") {
      for (const promotion of promoted.promotions) {
        options.onVerifierPromotion(promotion);
      }
    }
  }
  const violations = findRoutingPolicyViolations(
    defaultAdapter,
    effectiveStages,
    stageToggles,
  );
  return { stages: effectiveStages, violations };
}
