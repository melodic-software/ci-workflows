import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalEnum,
  readOptionalInteger,
  rejectUnknownKeys,
} from "./validators.ts";

const SIMPLIFICATION_KEYS: ReadonlySet<string> = new Set([
  "cadence",
  "trigger",
  "everyMerges",
  "intervalHours",
] satisfies (keyof ResolvedAutomationConfig["simplification"])[]);

const CADENCE_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "threshold",
] satisfies (keyof ResolvedAutomationConfig["simplification"]["cadence"])[]);

const CADENCE_KINDS = new Set<"commit-count" | "merge-count" | "interval-hours">([
  "commit-count",
  "merge-count",
  "interval-hours",
]);

const TRIGGER_MODES = new Set<"pre-review" | "post-merge-count" | "post-merge-interval">([
  "pre-review",
  "post-merge-count",
  "post-merge-interval",
]);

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
  rejectUnknownKeys(
    raw,
    SIMPLIFICATION_KEYS,
    "simplification",
    rejections,
    "simplification property",
  );
  if (raw.cadence !== undefined && !isPlainObject(raw.cadence)) {
    rejections.push({
      path: "simplification.cadence",
      message: "Expected cadence to be an object",
      code: "invalid-object",
    });
  }
  const cadenceRaw = isPlainObject(raw.cadence) ? raw.cadence : {};
  rejectUnknownKeys(
    cadenceRaw,
    CADENCE_KEYS,
    "simplification.cadence",
    rejections,
    "cadence property",
  );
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
    readOptionalInteger(cadenceRaw, "threshold", "simplification.cadence", rejections, {
      min: 1,
      max: 720,
    }) ?? defaults.cadence.threshold;

  const trigger =
    readOptionalEnum(
      raw,
      "trigger",
      "simplification",
      {
        allowed: TRIGGER_MODES,
        message: 'Expected "pre-review", "post-merge-count", or "post-merge-interval"',
      },
      rejections,
    ) ?? defaults.trigger;

  return {
    cadence: { kind, threshold },
    trigger,
    everyMerges:
      readOptionalInteger(raw, "everyMerges", "simplification", rejections, {
        min: 1,
        max: 200,
      }) ?? defaults.everyMerges,
    intervalHours:
      readOptionalInteger(raw, "intervalHours", "simplification", rejections, {
        min: 1,
        max: 720,
      }) ?? defaults.intervalHours,
  };
}
