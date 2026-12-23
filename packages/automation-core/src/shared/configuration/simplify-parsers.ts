import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalEnum,
  readOptionalPositiveInt,
} from "./validators.ts";

const CADENCE_KINDS = new Set<
  "commit-count" | "merge-count" | "interval-hours"
>(["commit-count", "merge-count", "interval-hours"]);

const TRIGGER_MODES = new Set<
  "pre-review" | "post-merge-count" | "post-merge-interval"
>(["pre-review", "post-merge-count", "post-merge-interval"]);

/** Parse `simplification` configuration section. */
export function parseSimplifyConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["simplification"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.simplification;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "simplification",
      message: "Expected simplification section to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  if (raw.cadence !== undefined && !isPlainObject(raw.cadence)) {
    rejections.push({
      path: "simplification.cadence",
      message: "Expected cadence to be an object",
      code: "invalid-object",
    });
  }
  const cadenceRaw = isPlainObject(raw.cadence) ? raw.cadence : {};
  const kind =
    readOptionalEnum(
      cadenceRaw,
      "kind",
      "simplification.cadence",
      {
        allowed: CADENCE_KINDS,
        message: 'Expected "commit-count", "merge-count", or "interval-hours"',
      },
      rejections,
    ) ?? defaults.cadence.kind;
  const threshold =
    readOptionalPositiveInt(
      cadenceRaw,
      "threshold",
      "simplification.cadence",
      rejections,
      1,
    ) ??
    readOptionalPositiveInt(
      raw,
      "prCadence",
      "simplification",
      rejections,
      1,
    ) ??
    defaults.cadence.threshold;

  const trigger =
    readOptionalEnum(
      raw,
      "trigger",
      "simplification",
      {
        allowed: TRIGGER_MODES,
        message:
          'Expected "pre-review", "post-merge-count", or "post-merge-interval"',
      },
      rejections,
    ) ?? defaults.trigger;

  return {
    cadence: { kind, threshold },
    trigger,
    everyMerges:
      readOptionalPositiveInt(
        raw,
        "everyMerges",
        "simplification",
        rejections,
        1,
      ) ?? defaults.everyMerges,
    intervalHours:
      readOptionalPositiveInt(
        raw,
        "intervalHours",
        "simplification",
        rejections,
        1,
      ) ?? defaults.intervalHours,
  };
}
