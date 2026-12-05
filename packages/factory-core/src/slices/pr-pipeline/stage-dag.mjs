/**
 * Declarative PR pipeline stage DAG planner (`parallel` fan-out vs `sync` sequential waves).
 * Pure JS, zero filesystem or network I/O.
 */

import { DEFAULT_PR_PIPELINE_STAGE_ORDER } from "../../shared/constants.mjs";

/** @typedef {import("../../shared/types.js").PipelineExecutionMode} PipelineExecutionMode */

export const DEFAULT_PR_STAGE_ORDER = DEFAULT_PR_PIPELINE_STAGE_ORDER;

/**
 * Plan ordered execution waves for enabled PR pipeline stages.
 * In `parallel` mode, all enabled stages run in a single wave.
 * In `sync` mode, each enabled stage runs in its own sequential wave in `stageOrder`.
 * @param {{
 *   readonly executionMode?: PipelineExecutionMode;
 *   readonly stageOrder?: readonly string[];
 *   readonly enabledStages: readonly string[];
 * }} input
 */
export function planStageExecution(input) {
  const executionMode = input.executionMode === "sync" ? "sync" : "parallel";
  const enabledSet = new Set(input.enabledStages);
  const requestedOrder =
    Array.isArray(input.stageOrder) && input.stageOrder.length > 0
      ? input.stageOrder
      : DEFAULT_PR_STAGE_ORDER;

  /** @type {string[]} */
  const orderedStages = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const stage of requestedOrder) {
    if (enabledSet.has(stage) && !seen.has(stage)) {
      seen.add(stage);
      orderedStages.push(stage);
    }
  }
  for (const stage of DEFAULT_PR_STAGE_ORDER) {
    if (enabledSet.has(stage) && !seen.has(stage)) {
      seen.add(stage);
      orderedStages.push(stage);
    }
  }
  for (const stage of input.enabledStages) {
    if (!seen.has(stage)) {
      seen.add(stage);
      orderedStages.push(stage);
    }
  }

  /** @type {readonly (readonly string[])[]} */
  const waves =
    orderedStages.length === 0
      ? Object.freeze([])
      : executionMode === "sync"
        ? Object.freeze(orderedStages.map((stage) => Object.freeze([stage])))
        : Object.freeze([Object.freeze([...orderedStages])]);

  return Object.freeze({
    executionMode,
    orderedStages: Object.freeze(orderedStages),
    waves,
  });
}
