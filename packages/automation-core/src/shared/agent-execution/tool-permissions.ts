import type { AgentInvocation, AllowedEffect } from "#shared/kernel/index.ts";

import { DEFAULT_HARNESS_REGISTRY, type HarnessRegistry } from "./harnesses/registry.ts";
import type { HarnessDriver } from "./harnesses/types.ts";
import { assertAllowedEffectsMatchedForTools, CANONICAL_TOOL_PERMISSIONS } from "./tool-policy.ts";

export { CANONICAL_TOOL_PERMISSIONS };

export interface ResolveToolsOptions {
  readonly registry?: HarnessRegistry | undefined;
}

export function resolveToolsForHarness(
  requestedTools: readonly string[],
  harnessOrDriver?: string | HarnessDriver,
  options: ResolveToolsOptions = {},
): readonly string[] {
  if (typeof harnessOrDriver === "object" && harnessOrDriver !== null) {
    return harnessOrDriver.resolveTools(requestedTools);
  }
  const registry = options.registry ?? DEFAULT_HARNESS_REGISTRY;
  const driver = registry.getDriver(harnessOrDriver ?? registry.defaultHarnessId);
  return driver.resolveTools(requestedTools);
}

export function assertAllowedEffectsMatched(
  invocation: AgentInvocation,
  allowedEffects: readonly AllowedEffect[],
  driverOrMutatingTools?: HarnessDriver | readonly string[],
): void {
  const extraMutatingTools =
    driverOrMutatingTools === undefined
      ? DEFAULT_HARNESS_REGISTRY.getDriver(DEFAULT_HARNESS_REGISTRY.defaultHarnessId).mutatingTools
      : "id" in driverOrMutatingTools
        ? driverOrMutatingTools.mutatingTools
        : driverOrMutatingTools;
  assertAllowedEffectsMatchedForTools(invocation, allowedEffects, extraMutatingTools);
}
