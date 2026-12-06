/**
 * Shared domain constants consolidated across `factory-core` vertical slices.
 * 100% pure JS — zero Node builtins, zero slice imports.
 */

export const DEFAULT_FACTORY_CONFIG_PATH = ".factory.json";

export const BYTES_PER_KB = 1024;

export const PULL_REQUEST_STATE = Object.freeze({
  OPEN: /** @type {const} */ ("OPEN"),
  CLOSED: /** @type {const} */ ("CLOSED"),
  MERGED: /** @type {const} */ ("MERGED"),
});

export const PR_PIPELINE_STAGES = Object.freeze({
  CODE_REVIEW: /** @type {const} */ ("code-review"),
  SECURITY_REVIEW: /** @type {const} */ ("security-review"),
  SPEC_VERIFY: /** @type {const} */ ("spec-verify"),
  BUGBOT_TRIAGE: /** @type {const} */ ("bugbot-triage"),
});

export const DEFAULT_PR_PIPELINE_STAGE_ORDER = Object.freeze([
  PR_PIPELINE_STAGES.CODE_REVIEW,
  PR_PIPELINE_STAGES.SECURITY_REVIEW,
  PR_PIPELINE_STAGES.SPEC_VERIFY,
  PR_PIPELINE_STAGES.BUGBOT_TRIAGE,
]);

export const CONWIP_DEFAULTS = Object.freeze({
  LOW_WATER: 10,
  HIGH_WATER: 25,
});

export const CHECK_SEVERITIES = Object.freeze({
  ERROR: /** @type {const} */ ("error"),
  WARNING: /** @type {const} */ ("warning"),
  INFO: /** @type {const} */ ("info"),
});

export const SHA_PATTERN = /^[0-9a-f]{40}$/iu;

export const MERGE_HOLD_LABELS = Object.freeze([
  "needs-human",
  "needs-owner-decision",
  "security: outside-actor",
  "do-not-merge",
  "wip",
]);

export const AGENT_PROVIDER_IDS = Object.freeze({
  CLAUDE: /** @type {const} */ ("claude"),
  CODEX: /** @type {const} */ ("codex"),
  GEMINI: /** @type {const} */ ("gemini"),
  CUSTOM_COMMAND: /** @type {const} */ ("custom-command"),
});

export const CAPABILITY_TIER_NAMES = Object.freeze({
  FAST: /** @type {const} */ ("fast"),
  STRONG: /** @type {const} */ ("strong"),
  FRONTIER: /** @type {const} */ ("frontier"),
});

export const CLAUDE_MODEL_ALIASES = Object.freeze({
  BEST: /** @type {const} */ ("best"),
  OPUS: /** @type {const} */ ("opus"),
  SONNET: /** @type {const} */ ("sonnet"),
});

const EMPTY_TIER_MODELS = Object.freeze({
  frontier: /** @type {const} */ (""),
  strong: /** @type {const} */ (""),
  fast: /** @type {const} */ (""),
});

/**
 * Declarative capability-tier -> provider model/effort routing metadata.
 * Non-Claude providers omit `--model` and `--effort` by default so each vendor CLI's
 * shipped default runs per `multi-agent/reference/vendors.md` Rule 1.
 */
export const PROVIDER_TIER_ROUTING = Object.freeze({
  [AGENT_PROVIDER_IDS.CLAUDE]: Object.freeze({
    tierModels: Object.freeze({
      [CAPABILITY_TIER_NAMES.FRONTIER]: CLAUDE_MODEL_ALIASES.BEST,
      [CAPABILITY_TIER_NAMES.STRONG]: CLAUDE_MODEL_ALIASES.OPUS,
      [CAPABILITY_TIER_NAMES.FAST]: CLAUDE_MODEL_ALIASES.SONNET,
    }),
    dispatchTierModels: Object.freeze({
      [CAPABILITY_TIER_NAMES.FRONTIER]: CLAUDE_MODEL_ALIASES.OPUS,
      [CAPABILITY_TIER_NAMES.STRONG]: CLAUDE_MODEL_ALIASES.OPUS,
      [CAPABILITY_TIER_NAMES.FAST]: CLAUDE_MODEL_ALIASES.SONNET,
    }),
    supportsEffortFlag: true,
  }),
  [AGENT_PROVIDER_IDS.CODEX]: Object.freeze({
    tierModels: EMPTY_TIER_MODELS,
    dispatchTierModels: EMPTY_TIER_MODELS,
    supportsEffortFlag: false,
  }),
  [AGENT_PROVIDER_IDS.GEMINI]: Object.freeze({
    tierModels: EMPTY_TIER_MODELS,
    dispatchTierModels: EMPTY_TIER_MODELS,
    supportsEffortFlag: false,
  }),
  [AGENT_PROVIDER_IDS.CUSTOM_COMMAND]: Object.freeze({
    tierModels: EMPTY_TIER_MODELS,
    dispatchTierModels: EMPTY_TIER_MODELS,
    supportsEffortFlag: false,
  }),
});

export const HAIKU_MODEL_PATTERN = /(?:^|[-_./:])haiku(?:$|[-_./:[\]0-9])/iu;
export const FRONTIER_MODEL_PATTERN =
  /^(?:best|fable)(?:\[[^\]]+\])?$|(?:^|[-_./:])fable(?:$|[-_./:[\]0-9])/iu;
export const STRONG_MODEL_PATTERN =
  /^opus(?:plan|\[[^\]]+\])?$|(?:^|[-_./:])opus(?:$|[-_./:[\]0-9])/iu;
export const FAST_MODEL_PATTERN =
  /^sonnet(?:\[[^\]]+\])?$|(?:^|[-_./:])sonnet(?:$|[-_./:[\]0-9])/iu;
export const CLAUDE_FAMILY_MODEL_PATTERN =
  /(?:^|[-_./:])claude(?:$|[-_./:[\]0-9])/iu;
export const OPENAI_MODEL_PATTERN =
  /^(?:gpt|o[134]|codex)(?:$|[-_./:0-9])|(?:^|[-_./:])(?:gpt|codex)(?:$|[-_./:0-9])/iu;
export const GEMINI_MODEL_PATTERN = /(?:^|[-_./:])gemini(?:$|[-_./:0-9])/iu;

/**
 * Return true when `model` names any Claude alias (`best`, `fable`, `opus`, `sonnet`, `haiku`)
 * or `claude-*` family identifier.
 * @param {string} model
 * @returns {boolean}
 */
export function isClaudeModelIdentifier(model) {
  const normalized = model.trim();
  if (normalized === "") return false;
  return (
    HAIKU_MODEL_PATTERN.test(normalized) ||
    FRONTIER_MODEL_PATTERN.test(normalized) ||
    STRONG_MODEL_PATTERN.test(normalized) ||
    FAST_MODEL_PATTERN.test(normalized) ||
    CLAUDE_FAMILY_MODEL_PATTERN.test(normalized)
  );
}
