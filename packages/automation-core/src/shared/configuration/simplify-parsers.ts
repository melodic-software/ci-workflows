import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  readOptionalEnumValue,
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

const CADENCE_KIND_SPEC = {
  allowed: ["commit-count", "merge-count", "interval-hours"] as const,
  label: "cadence kind",
  notAFix: DEFAULT_THEN_APPLIES,
};

const TRIGGER_SPEC = {
  allowed: ["pre-review", "post-merge-count", "post-merge-interval"] as const,
  label: "simplification trigger",
  notAFix: DEFAULT_THEN_APPLIES,
};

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
    readOptionalEnumValue(
      cadenceRaw.kind,
      "simplification.cadence.kind",
      CADENCE_KIND_SPEC,
      rejections,
    ) ?? defaults.cadence.kind;
  const threshold =
    readOptionalInteger(cadenceRaw, "threshold", "simplification.cadence", rejections, {
      min: 1,
      max: 720,
    }) ?? defaults.cadence.threshold;

  const trigger =
    readOptionalEnumValue(raw.trigger, "simplification.trigger", TRIGGER_SPEC, rejections) ??
    defaults.trigger;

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
