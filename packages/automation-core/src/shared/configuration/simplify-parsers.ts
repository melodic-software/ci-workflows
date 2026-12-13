import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalPositiveInt,
  readOptionalString,
} from "./validators.ts";

const CADENCE_KINDS = new Set<
  "commit-count" | "merge-count" | "interval-hours"
>(["commit-count", "merge-count", "interval-hours"]);

const TRIGGER_MODES = new Set<
  "pre-review" | "post-merge-count" | "post-merge-interval"
>(["pre-review", "post-merge-count", "post-merge-interval"]);

/** Parse `simplification` (and Wave 1-2 `simplify` alias) configuration. */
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
  const cadenceRaw = isPlainObject(raw.cadence) ? raw.cadence : undefined;
  const kindRaw =
    cadenceRaw === undefined
      ? undefined
      : readOptionalString(
          cadenceRaw,
          "kind",
          "simplification.cadence",
          rejections,
        );
  const kind =
    kindRaw !== undefined &&
    CADENCE_KINDS.has(
      kindRaw as "commit-count" | "merge-count" | "interval-hours",
    )
      ? (kindRaw as "commit-count" | "merge-count" | "interval-hours")
      : defaults.cadence.kind;
  const threshold =
    (cadenceRaw === undefined
      ? undefined
      : readOptionalPositiveInt(
          cadenceRaw,
          "threshold",
          "simplification.cadence",
          rejections,
          1,
        )) ??
    readOptionalPositiveInt(
      raw,
      "prCadence",
      "simplification",
      rejections,
      1,
    ) ??
    defaults.cadence.threshold;

  const triggerRaw = readOptionalString(
    raw,
    "trigger",
    "simplification",
    rejections,
  );
  const trigger =
    triggerRaw !== undefined &&
    TRIGGER_MODES.has(
      triggerRaw as "pre-review" | "post-merge-count" | "post-merge-interval",
    )
      ? (triggerRaw as
          | "pre-review"
          | "post-merge-count"
          | "post-merge-interval")
      : defaults.trigger;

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
