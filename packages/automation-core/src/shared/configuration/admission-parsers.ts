import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalPositiveInt,
  readOptionalStringArray,
} from "./validators.ts";

/** Parse `workAdmission` (and Wave 1-2 `admission`/`intake` aliases). */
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
  const lowWater =
    readOptionalPositiveInt(raw, "lowWater", "workAdmission", rejections, 0) ??
    defaults.lowWater;
  const highWater =
    readOptionalPositiveInt(raw, "highWater", "workAdmission", rejections, 1) ??
    defaults.highWater;
  if (highWater < lowWater) {
    rejections.push({
      path: "workAdmission.highWater",
      message: `highWater (${highWater}) cannot be lower than lowWater (${lowWater})`,
      code: "invalid-watermarks",
    });
  }
  return {
    enabled:
      readOptionalBoolean(raw, "enabled", "workAdmission", rejections) ??
      defaults.enabled,
    lowWater,
    highWater,
    bypassTags:
      readOptionalStringArray(raw, "bypassTags", "workAdmission", rejections) ??
      defaults.bypassTags,
    scopeMemoryPaths:
      readOptionalStringArray(
        raw,
        "scopeMemoryPaths",
        "workAdmission",
        rejections,
      ) ?? defaults.scopeMemoryPaths,
  };
}
