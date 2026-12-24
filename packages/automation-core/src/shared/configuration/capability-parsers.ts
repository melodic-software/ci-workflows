import { ALLOWED_EFFECTS } from "#shared/kernel/index.ts";

import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type {
  CapabilityActivityPolicy,
  CapabilityGrantPolicy,
  Rejection,
  ResolvedAutomationConfig,
} from "./types.ts";
import {
  acceptsObject,
  readEnumValue,
  readObject,
  readOptionalBoolean,
  rejectFound,
  rejectUnknownKeys,
} from "./validators.ts";

const CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "allowedEffects",
  "activities",
] satisfies (keyof CapabilityGrantPolicy)[]);

const CAPABILITY_ACTIVITY_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "effect",
] satisfies (keyof CapabilityActivityPolicy)[]);

const EFFECT_SPEC = {
  allowed: ALLOWED_EFFECTS,
  label: "effect",
  notAFix: "naming a wider effect than the work needs",
};

function parseAllowedEffects(
  raw: unknown,
  path: string,
  rejections: Rejection[],
): CapabilityGrantPolicy["allowedEffects"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0 || new Set(raw).size !== raw.length) {
    return rejectFound(
      raw,
      path,
      {
        expected: "a non-empty list of distinct effects",
        fix: `use ${ALLOWED_EFFECTS.join(", ")}; to permit none, replace it with "enabled": false`,
        notAFix: "only deleting it, which permits every effect",
        code: "invalid-array",
      },
      rejections,
    );
  }
  return raw.flatMap(
    (effect, index) => readEnumValue(effect, `${path}[${index}]`, EFFECT_SPEC, rejections) ?? [],
  );
}

function parseActivity(
  raw: unknown,
  path: string,
  rejections: Rejection[],
): CapabilityActivityPolicy | undefined {
  const activity = readObject(raw, path, "activity", rejections);
  if (activity === undefined) {
    return undefined;
  }
  rejectUnknownKeys(activity, CAPABILITY_ACTIVITY_KEYS, path, rejections, "activity property");
  const enabled = readOptionalBoolean(activity, "enabled", path, rejections);
  const effect = readEnumValue(activity.effect, `${path}.effect`, EFFECT_SPEC, rejections);
  return effect === undefined
    ? undefined
    : { ...(enabled === undefined ? {} : { enabled }), effect };
}

function parseActivities(
  raw: unknown,
  path: string,
  rejections: Rejection[],
): CapabilityGrantPolicy["activities"] {
  if (raw === undefined) {
    return undefined;
  }
  const activities = readObject(raw, path, "activities", rejections);
  if (activities === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(activities).flatMap(([name, entry]) => {
      const activity = parseActivity(entry, `${path}.${name}`, rejections);
      return activity === undefined ? [] : [[name, activity] as const];
    }),
  );
}

export function parseCapabilitiesConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["capabilities"] {
  if (raw === undefined) {
    return DEFAULT_AUTOMATION_CONFIG.capabilities;
  }
  if (!acceptsObject(raw, "capabilities", "capabilities", rejections))
    return DEFAULT_AUTOMATION_CONFIG.capabilities;
  const capabilities: [string, CapabilityGrantPolicy][] = [];
  for (const [id, entry] of Object.entries(raw)) {
    const path = `capabilities.${id}`;
    if (!acceptsObject(entry, path, "capability", rejections)) continue;
    rejectUnknownKeys(entry, CAPABILITY_KEYS, path, rejections, "capability property");
    const enabled = readOptionalBoolean(entry, "enabled", path, rejections);
    const allowedEffects = parseAllowedEffects(
      entry.allowedEffects,
      `${path}.allowedEffects`,
      rejections,
    );
    const activities = parseActivities(entry.activities, `${path}.activities`, rejections);
    capabilities.push([
      id,
      {
        ...(enabled === undefined ? {} : { enabled }),
        ...(allowedEffects === undefined ? {} : { allowedEffects }),
        ...(activities === undefined ? {} : { activities }),
      },
    ]);
  }
  return Object.fromEntries(capabilities);
}
