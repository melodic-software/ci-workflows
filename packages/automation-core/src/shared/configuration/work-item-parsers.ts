import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalString,
} from "./validators.ts";

/** Parse investigation branch prefix settings. */
export function parseInvestigationConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["investigation"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.investigation;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "investigation",
      message: "Expected investigation to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  return {
    enabled:
      readOptionalBoolean(raw, "enabled", "investigation", rejections) ??
      defaults.enabled,
    branchPrefix:
      readOptionalString(raw, "branchPrefix", "investigation", rejections) ??
      defaults.branchPrefix,
  };
}

/** Parse the `implementation` section (`implementation.inlineRefine.enabled`). */
export function parseImplementationConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["implementation"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.implementation;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "implementation",
      message: "Expected implementation to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  const { inlineRefine } = raw;
  if (inlineRefine === undefined) {
    return defaults;
  }
  const path = "implementation.inlineRefine";
  if (!isPlainObject(inlineRefine)) {
    rejections.push({
      path,
      message: "Expected inlineRefine to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  return {
    inlineRefine: {
      enabled:
        readOptionalBoolean(inlineRefine, "enabled", path, rejections) ??
        defaults.inlineRefine.enabled,
    },
  };
}
