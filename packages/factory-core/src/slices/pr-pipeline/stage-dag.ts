/**
 * Declarative PR pipeline stage DAG planner (`parallel` fan-out vs `sync` sequential waves).
 * Pure TS, zero filesystem or network I/O.
 */

import { DEFAULT_PR_PIPELINE_STAGE_ORDER } from "../../shared/constants.mjs";
import type { PipelineExecutionMode } from "../../shared/types.ts";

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
  const requestedOrder =
    Array.isArray(input.stageOrder) && input.stageOrder.length > 0
      ? input.stageOrder
      : DEFAULT_PR_STAGE_ORDER;

  const orderedStages: string[] = [];
  const seen = new Set<string>();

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

  const waves: readonly (readonly string[])[] =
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
