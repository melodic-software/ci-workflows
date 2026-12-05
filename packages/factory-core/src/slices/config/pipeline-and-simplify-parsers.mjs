/**
 * Pure-JS section parsers for `.factory.json` (`pipeline` DAG ordering and `conveyor.simplify` cadence).
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_FACTORY_CONFIG } from "./config-defaults.mjs";
import {
  assertAllowedKeys,
  ConfigValidationError,
  expectRecord,
} from "./config-validators.mjs";

/** @typedef {import("../../shared/types.js").PipelineExecutionMode} PipelineExecutionMode */
/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */
/** @typedef {import("../../shared/types.js").SimplifyTrigger} SimplifyTrigger */

const ALLOWED_EXECUTION_MODES = new Set(["parallel", "sync"]);
const CANONICAL_SYNC_ORDER = Object.freeze([
  "code-review",
  "security-review",
  "spec-verify",
  "bugbot-triage",
]);
const ALLOWED_PIPELINE_STAGES = new Set(CANONICAL_SYNC_ORDER);
const ALLOWED_SIMPLIFY_TRIGGERS = new Set([
  "pre-review",
  "post-merge-count",
  "post-merge-interval",
]);

/**
 * Parse optional `pipeline` DAG configuration (`executionMode` and `stageOrder`).
 * In `sync` mode, `stageOrder` must be a monotonic subsequence of the workflow DAG order
 * (`code-review` -> `security-review` -> `spec-verify` -> `bugbot-triage`) so unsupported
 * reorderings fail closed instead of being silently ignored.
 * @param {unknown} raw
 * @returns {ResolvedFactoryConfig["pipeline"]}
 */
export function parsePipeline(raw) {
  if (raw === undefined) return DEFAULT_FACTORY_CONFIG.pipeline;
  const obj = expectRecord(raw, "pipeline");
  assertAllowedKeys(obj, new Set(["executionMode", "stageOrder"]), "pipeline");
  const executionMode =
    obj.executionMode ?? DEFAULT_FACTORY_CONFIG.pipeline.executionMode;
  if (
    typeof executionMode !== "string" ||
    !ALLOWED_EXECUTION_MODES.has(executionMode)
  ) {
    throw new ConfigValidationError(
      'pipeline.executionMode must be "parallel" or "sync"',
    );
  }
  let stageOrder = DEFAULT_FACTORY_CONFIG.pipeline.stageOrder;
  if (obj.stageOrder !== undefined) {
    if (!Array.isArray(obj.stageOrder) || obj.stageOrder.length === 0) {
      throw new ConfigValidationError(
        "pipeline.stageOrder must be a non-empty array",
      );
    }
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {string[]} */
    const cleaned = [];
    for (const stage of obj.stageOrder) {
      if (typeof stage !== "string" || !ALLOWED_PIPELINE_STAGES.has(stage)) {
        throw new ConfigValidationError(
          `pipeline.stageOrder contains unsupported stage "${String(stage)}"`,
        );
      }
      if (seen.has(stage)) {
        throw new ConfigValidationError(
          `pipeline.stageOrder contains duplicate stage "${stage}"`,
        );
      }
      seen.add(stage);
      cleaned.push(stage);
    }
    if (executionMode === "sync") {
      let lastRank = -1;
      for (const stage of cleaned) {
        const rank = CANONICAL_SYNC_ORDER.indexOf(stage);
        if (rank < lastRank) {
          throw new ConfigValidationError(
            `pipeline.stageOrder in "sync" mode must follow canonical workflow order (${CANONICAL_SYNC_ORDER.join(" -> ")}); got [${cleaned.join(", ")}]`,
          );
        }
        lastRank = rank;
      }
    }
    stageOrder = Object.freeze(cleaned);
  }
  return Object.freeze({
    executionMode: /** @type {PipelineExecutionMode} */ (executionMode),
    stageOrder,
  });
}

/**
 * Parse `conveyor.postMergeSimplifyEvery` and optional `conveyor.simplify` together,
 * enforcing 1..200 bounds and rejecting conflicting explicit values.
 * @param {unknown} rawSimplify
 * @param {unknown} rawPostMergeEvery
 */
export function parseSimplifyPolicy(rawSimplify, rawPostMergeEvery) {
  const defaultEvery = DEFAULT_FACTORY_CONFIG.conveyor.postMergeSimplifyEvery;
  const baseEvery = rawPostMergeEvery ?? defaultEvery;
  if (
    !Number.isInteger(baseEvery) ||
    /** @type {number} */ (baseEvery) < 1 ||
    /** @type {number} */ (baseEvery) > 200
  ) {
    throw new ConfigValidationError(
      "conveyor.postMergeSimplifyEvery must be an integer between 1 and 200",
    );
  }
  const simplify = parseSimplify(
    rawSimplify,
    /** @type {number} */ (baseEvery),
  );
  if (
    rawPostMergeEvery !== undefined &&
    rawSimplify !== undefined &&
    typeof rawSimplify === "object" &&
    rawSimplify !== null &&
    Object.hasOwn(rawSimplify, "everyMerges") &&
    baseEvery !== simplify.everyMerges
  ) {
    throw new ConfigValidationError(
      `conveyor.postMergeSimplifyEvery (${String(baseEvery)}) conflicts with conveyor.simplify.everyMerges (${String(simplify.everyMerges)})`,
    );
  }
  return Object.freeze({
    postMergeSimplifyEvery:
      rawPostMergeEvery !== undefined
        ? /** @type {number} */ (baseEvery)
        : simplify.everyMerges,
    simplify,
  });
}

/**
 * Parse optional `conveyor.simplify` cadence policy, staying backwards-compatible
 * with `conveyor.postMergeSimplifyEvery`.
 * @param {unknown} raw
 * @param {number} fallbackEveryMerges
 * @returns {ResolvedFactoryConfig["conveyor"]["simplify"]}
 */
export function parseSimplify(raw, fallbackEveryMerges) {
  const base = DEFAULT_FACTORY_CONFIG.conveyor.simplify;
  if (raw === undefined) {
    return Object.freeze({
      trigger: base.trigger,
      everyMerges: fallbackEveryMerges,
      intervalHours: base.intervalHours,
    });
  }
  const obj = expectRecord(raw, "conveyor.simplify");
  assertAllowedKeys(
    obj,
    new Set(["trigger", "everyMerges", "intervalHours"]),
    "conveyor.simplify",
  );
  const trigger = obj.trigger ?? base.trigger;
  if (typeof trigger !== "string" || !ALLOWED_SIMPLIFY_TRIGGERS.has(trigger)) {
    throw new ConfigValidationError(
      'conveyor.simplify.trigger must be "pre-review", "post-merge-count", or "post-merge-interval"',
    );
  }
  const everyMerges = obj.everyMerges ?? fallbackEveryMerges;
  if (
    !Number.isInteger(everyMerges) ||
    /** @type {number} */ (everyMerges) < 1 ||
    /** @type {number} */ (everyMerges) > 200
  ) {
    throw new ConfigValidationError(
      "conveyor.simplify.everyMerges must be an integer between 1 and 200",
    );
  }
  const intervalHours = obj.intervalHours ?? base.intervalHours;
  if (
    !Number.isInteger(intervalHours) ||
    /** @type {number} */ (intervalHours) < 1 ||
    /** @type {number} */ (intervalHours) > 720
  ) {
    throw new ConfigValidationError(
      "conveyor.simplify.intervalHours must be an integer between 1 and 720",
    );
  }
  return Object.freeze({
    trigger: /** @type {SimplifyTrigger} */ (trigger),
    everyMerges: /** @type {number} */ (everyMerges),
    intervalHours: /** @type {number} */ (intervalHours),
  });
}
