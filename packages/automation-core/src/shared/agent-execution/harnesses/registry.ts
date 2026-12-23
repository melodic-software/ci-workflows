/**
 * Zone 2 harness registry and stage-execution resolution helpers.
 */

import {
  type HarnessId,
  type ResolvedAutomationConfig,
  SecurityGuardError,
  type StageExecutionConfig,
} from "#shared/kernel/index.ts";
import { getProviderMetadata } from "../provider-catalog.ts";
import { claudeCodeDriver } from "./claude-code/driver.ts";
import type { HarnessDriver } from "./types.ts";

export const HARNESS_DRIVERS = Object.freeze({
  "claude-code": claudeCodeDriver,
});

/** Looks up a `HarnessDriver` by harness ID or provider alias. */
export function getHarnessDriver(harnessOrProvider: string): HarnessDriver {
  return HARNESS_DRIVERS[getProviderMetadata(harnessOrProvider).defaultHarness];
}

/** Resolves effective stage harness, provider, model, effort, and maxTurns from `ResolvedAutomationConfig`. */
export function resolveStageAdapterConfig(params: {
  readonly config: ResolvedAutomationConfig;
  readonly stage: string;
}): {
  readonly harness: HarnessId;
  readonly provider: string;
  readonly model?: string | undefined;
  readonly effort?: StageExecutionConfig["effort"] | undefined;
  readonly maxTurns?: number | undefined;
  readonly stageConfig?: StageExecutionConfig | undefined;
} {
  const stageConfig = params.config.execution.stages[params.stage];
  const harness =
    stageConfig?.harness ??
    (stageConfig?.provider !== undefined
      ? getProviderMetadata(stageConfig.provider).defaultHarness
      : params.config.execution.defaultHarness);
  if (!params.config.execution.harnesses.includes(harness)) {
    throw new SecurityGuardError(
      "HARNESS_NOT_PERMITTED",
      `harness "${harness}" is not enabled in execution.harnesses for stage "${params.stage}"`,
    );
  }
  const provider = stageConfig?.provider ?? getProviderMetadata(harness).id;
  return Object.freeze({
    harness,
    provider,
    ...(stageConfig?.model !== undefined ? { model: stageConfig.model } : {}),
    ...(stageConfig?.effort !== undefined
      ? { effort: stageConfig.effort }
      : {}),
    ...(stageConfig?.maxTurns !== undefined
      ? { maxTurns: stageConfig.maxTurns }
      : {}),
    ...(stageConfig !== undefined ? { stageConfig } : {}),
  });
}
