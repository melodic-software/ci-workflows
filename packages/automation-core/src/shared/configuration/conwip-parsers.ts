import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalPositiveInt,
  readOptionalString,
} from "./validators.ts";

/** Parse CONWIP watermark overrides (`conwip` / `conveyor` section) cleanly. */
export function parseConwipWatermarks(
  raw: unknown,
  base: ResolvedAutomationConfig["workAdmission"],
  rejections: Rejection[],
): ResolvedAutomationConfig["workAdmission"] {
  if (raw === undefined) {
    return base;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "conwip",
      message: "Expected conwip section to be an object",
      code: "invalid-object",
    });
    return base;
  }
  const highWater =
    readOptionalPositiveInt(
      raw,
      "maxOpenWorkPullRequests",
      "conwip",
      rejections,
      1,
    ) ??
    readOptionalPositiveInt(raw, "highWater", "conwip", rejections, 1) ??
    base.highWater;
  const lowWater =
    readOptionalPositiveInt(raw, "lowWater", "conwip", rejections, 0) ??
    Math.min(base.lowWater, highWater);
  return {
    ...base,
    lowWater,
    highWater,
  };
}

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
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    branchPrefix:
      readOptionalString(raw, "branchPrefix", "investigation", rejections) ??
      defaults.branchPrefix,
  };
}
