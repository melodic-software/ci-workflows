import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readObject,
  readOptionalBoolean,
  readOptionalString,
  rejectUnknownKeys,
} from "./validators.ts";

const IMPLEMENTATION_KEYS: ReadonlySet<string> = new Set([
  "inlineRefine",
] satisfies (keyof ResolvedAutomationConfig["implementation"])[]);

const INLINE_REFINE_KEYS: ReadonlySet<string> = new Set([
  "enabled",
] satisfies (keyof ResolvedAutomationConfig["implementation"]["inlineRefine"])[]);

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

export function parseImplementationConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["implementation"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.implementation;
  if (raw === undefined) {
    return defaults;
  }
  const implementation = readObject(
    raw,
    "implementation",
    "implementation",
    rejections,
  );
  if (implementation === undefined) {
    return defaults;
  }
  rejectUnknownKeys(
    implementation,
    IMPLEMENTATION_KEYS,
    "implementation",
    rejections,
    "implementation property",
  );
  if (implementation.inlineRefine === undefined) {
    return defaults;
  }
  const inlineRefine = readObject(
    implementation.inlineRefine,
    "implementation.inlineRefine",
    "inlineRefine",
    rejections,
  );
  if (inlineRefine === undefined) {
    return defaults;
  }
  rejectUnknownKeys(
    inlineRefine,
    INLINE_REFINE_KEYS,
    "implementation.inlineRefine",
    rejections,
    "inlineRefine property",
  );
  return {
    inlineRefine: {
      enabled:
        readOptionalBoolean(
          inlineRefine,
          "enabled",
          "implementation.inlineRefine",
          rejections,
        ) ?? defaults.inlineRefine.enabled,
    },
  };
}
