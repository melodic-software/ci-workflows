/**
 * Declarative PR pipeline stage DAG planner (`parallel` fan-out vs `sync` sequential waves).
 * Pure TS, zero filesystem or network I/O.
 */

import {
  DEFAULT_PR_PIPELINE_STAGE_ORDER,
  type PipelineExecutionMode,
} from "#shared/kernel/index.ts";

export const DEFAULT_PR_STAGE_ORDER: readonly string[] =
  DEFAULT_PR_PIPELINE_STAGE_ORDER;

export interface StageExecutionPlan {
  readonly executionMode: PipelineExecutionMode;
  readonly orderedStages: readonly string[];
  readonly waves: readonly (readonly string[])[];
}

/**
 * Plan ordered execution waves for enabled PR pipeline stages.
 */
export function planStageExecution(input: {
  readonly executionMode?: PipelineExecutionMode;
  readonly stageOrder?: readonly string[];
  readonly enabledStages: readonly string[];
}): StageExecutionPlan {
  const executionMode: PipelineExecutionMode =
    input.executionMode === "sync" ? "sync" : "parallel";
  const enabledSet = new Set(input.enabledStages);
  const requestedOrder = Array.isArray(input.stageOrder)
    ? input.stageOrder
    : [];
  const orderedStages = [
    ...new Set([
      ...requestedOrder,
      ...DEFAULT_PR_STAGE_ORDER,
      ...input.enabledStages,
    ]),
  ].filter((stage) => enabledSet.has(stage));

  const waves: readonly (readonly string[])[] =
    executionMode === "sync"
      ? orderedStages.map((stage) => Object.freeze([stage]))
      : orderedStages.length === 0
        ? []
        : [Object.freeze([...orderedStages])];

  return Object.freeze({
    executionMode,
    orderedStages: Object.freeze(orderedStages),
    waves: Object.freeze(waves),
  });
}
