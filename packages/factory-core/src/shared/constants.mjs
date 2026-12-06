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
