import {
  type HarnessId,
  type ResolvedAutomationConfig,
  SecurityGuardError,
  type StageExecutionConfig,
} from "#shared/kernel/index.ts";

import { getProviderMetadata } from "../provider-catalog.ts";
import { claudeCodeDriver } from "./claude-code/driver.ts";
import { codexDriver } from "./codex/driver.ts";
import { geminiDriver } from "./gemini/driver.ts";
import type { HarnessDriver } from "./types.ts";

export interface HarnessRegistry {
  readonly defaultHarnessId: HarnessId;
  getDriver(harnessOrProvider: string): HarnessDriver;
  hasDriver(harnessOrProvider: string): boolean;
  listDrivers(): readonly HarnessDriver[];
}

export const HARNESS_DRIVERS: Readonly<Record<HarnessId, HarnessDriver>> = Object.freeze({
  "claude-code": claudeCodeDriver,
  codex: codexDriver,
  gemini: geminiDriver,
});

export function createHarnessRegistry(
  drivers: Readonly<Record<string, HarnessDriver>> = HARNESS_DRIVERS,
  defaultHarnessId?: HarnessId,
): HarnessRegistry {
  const byKey = new Map<string, HarnessDriver>();
  let firstHarnessId: HarnessId | undefined;
  for (const [key, driver] of Object.entries(drivers)) {
    const normalizedKey = key.trim().toLowerCase();
    const normalizedDriverId = driver.id.trim().toLowerCase();
    if (normalizedKey !== normalizedDriverId) {
      throw new SecurityGuardError(
        "HARNESS_KEY_MISMATCH",
        `harness registry key "${key}" must match driver.id "${driver.id}"`,
      );
    }
    byKey.set(normalizedKey, driver);
    firstHarnessId ??= driver.id;
  }
  const resolvedDefaultHarnessId = defaultHarnessId ?? firstHarnessId ?? "claude-code";

  const resolveKey = (harnessOrProvider: string): HarnessDriver | undefined => {
    const normalized = harnessOrProvider.trim().toLowerCase();
    const direct = byKey.get(normalized);
    if (direct !== undefined) {
      return direct;
    }
    try {
      const canonicalHarness = getProviderMetadata(harnessOrProvider).defaultHarness;
      return byKey.get(canonicalHarness.toLowerCase());
    } catch (error) {
      if (error instanceof SecurityGuardError && error.code === "UNKNOWN_PROVIDER") {
        return undefined;
      }
      throw error;
    }
  };

  return Object.freeze({
    defaultHarnessId: resolvedDefaultHarnessId,
    getDriver(harnessOrProvider: string): HarnessDriver {
      const driver = resolveKey(harnessOrProvider);
      if (driver === undefined) {
        throw new SecurityGuardError(
          "UNKNOWN_PROVIDER",
          `unknown agent harness or provider "${harnessOrProvider}"`,
        );
      }
      return driver;
    },
    hasDriver(harnessOrProvider: string): boolean {
      return resolveKey(harnessOrProvider) !== undefined;
    },
    listDrivers(): readonly HarnessDriver[] {
      return Object.freeze([...new Set(byKey.values())]);
    },
  });
}

export const DEFAULT_HARNESS_REGISTRY: HarnessRegistry = createHarnessRegistry(HARNESS_DRIVERS);

export function getHarnessDriver(harnessOrProvider: string): HarnessDriver {
  return DEFAULT_HARNESS_REGISTRY.getDriver(harnessOrProvider);
}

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
    (stageConfig?.provider === undefined
      ? params.config.execution.defaultHarness
      : getProviderMetadata(stageConfig.provider).defaultHarness);
  if (!params.config.execution.harnesses.includes(harness)) {
    throw new SecurityGuardError(
      "HARNESS_NOT_PERMITTED",
      `harness "${harness}" is not enabled in execution.harnesses for stage "${params.stage}"`,
    );
  }
  const provider = stageConfig?.provider ?? getProviderMetadata(harness).id;
  const canonicalProvider = getProviderMetadata(provider).id;
  const harnessProvider = getProviderMetadata(harness).id;
  if (canonicalProvider !== harnessProvider) {
    throw new SecurityGuardError(
      "PROVIDER_HARNESS_MISMATCH",
      `provider "${provider}" (${canonicalProvider}) does not match harness "${harness}" (${harnessProvider}) for stage "${params.stage}"`,
    );
  }
  return Object.freeze({
    harness,
    provider: canonicalProvider,
    ...(stageConfig?.model === undefined ? {} : { model: stageConfig.model }),
    ...(stageConfig?.effort === undefined ? {} : { effort: stageConfig.effort }),
    ...(stageConfig?.maxTurns === undefined ? {} : { maxTurns: stageConfig.maxTurns }),
    ...(stageConfig === undefined ? {} : { stageConfig }),
  });
}
