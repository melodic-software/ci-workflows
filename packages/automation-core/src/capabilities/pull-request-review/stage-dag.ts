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

function appendEnabledFrom(
  source: readonly string[],
  enabledSet: ReadonlySet<string>,
  seen: Set<string>,
  out: string[],
): void {
  for (const stage of source) {
    if (enabledSet.has(stage) && !seen.has(stage)) {
      seen.add(stage);
      out.push(stage);
    }
  }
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
  appendEnabledFrom(requestedOrder, enabledSet, seen, orderedStages);
  appendEnabledFrom(DEFAULT_PR_STAGE_ORDER, enabledSet, seen, orderedStages);
  appendEnabledFrom(input.enabledStages, enabledSet, seen, orderedStages);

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
