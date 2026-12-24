import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalInteger,
  readOptionalStringArray,
  rejectUnknownKeys,
} from "./validators.ts";

const WORK_ADMISSION_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "lowWater",
  "highWater",
  "bypassTags",
  "scopeMemoryPaths",
] satisfies (keyof ResolvedAutomationConfig["workAdmission"])[]);

export function parseAdmissionConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["workAdmission"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.workAdmission;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "workAdmission",
      message: "Expected workAdmission section to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(
    raw,
    WORK_ADMISSION_KEYS,
    "workAdmission",
    rejections,
    "workAdmission property",
  );
  const lowWater =
    readOptionalInteger(raw, "lowWater", "workAdmission", rejections, { min: 0, max: 500 }) ??
    defaults.lowWater;
  const highWater =
    readOptionalInteger(raw, "highWater", "workAdmission", rejections, { min: 1, max: 1000 }) ??
    defaults.highWater;
  if (highWater < lowWater) {
    rejections.push({
      path: "workAdmission.highWater",
      message: `highWater (${highWater}) cannot be lower than lowWater (${lowWater})`,
      code: "invalid-watermarks",
    });
  }
  return {
    enabled: readOptionalBoolean(raw, "enabled", "workAdmission", rejections) ?? defaults.enabled,
    lowWater,
    highWater,
    bypassTags:
      readOptionalStringArray(raw, "bypassTags", "workAdmission", rejections) ??
      defaults.bypassTags,
    scopeMemoryPaths:
      readOptionalStringArray(raw, "scopeMemoryPaths", "workAdmission", rejections) ??
      defaults.scopeMemoryPaths,
  };
}
