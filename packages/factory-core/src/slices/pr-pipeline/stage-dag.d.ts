import type { PipelineExecutionMode } from "../../shared/types.js";

export declare const DEFAULT_PR_STAGE_ORDER: readonly string[];

export declare function planStageExecution(input: {
  readonly executionMode?: PipelineExecutionMode;
  readonly stageOrder?: readonly string[];
  readonly enabledStages: readonly string[];
}): {
  readonly executionMode: PipelineExecutionMode;
  readonly orderedStages: readonly string[];
  readonly waves: readonly (readonly string[])[];
};
