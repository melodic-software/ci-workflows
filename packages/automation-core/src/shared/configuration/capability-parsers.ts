import {
  ALLOWED_EFFECTS,
  isValidAllowedPrefetchHost,
  MAX_ALLOWED_PREFETCH_HOSTS,
} from "#shared/kernel/index.ts";

import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { rejectRepeatedItem } from "./list-readers.ts";
import type {
  CapabilityActivityPolicy,
  CapabilityGrantPolicy,
  Rejection,
  ResolvedAutomationConfig,
} from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  readEnumValue,
  readObject,
  readOptionalBoolean,
  rejectFound,
  rejectUnknownKeys,
} from "./validators.ts";

const CAPABILITY_KEY_LIST = [
  "enabled",
  "allowedEffects",
  "activities",
] as const satisfies readonly (keyof CapabilityGrantPolicy)[];

const CAPABILITY_KEYS: ReadonlySet<string> = new Set(CAPABILITY_KEY_LIST);

const AD_HOC_AGENT_CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  ...CAPABILITY_KEY_LIST,
  "allowedPrefetchHosts",
  "allowVerifyShell",
] as const satisfies readonly (keyof CapabilityGrantPolicy)[]);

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
        notAFix:
          "deleting the list to disable the capability, because the broker's limit for that capability still applies",
        code: "invalid-array",
      },
      rejections,
    );
  }
  return raw.flatMap(
    (effect, index) => readEnumValue(effect, `${path}[${index}]`, EFFECT_SPEC, rejections) ?? [],
  );
}

function parseAllowedPrefetchHostsConfig(
  raw: unknown,
  path: string,
  rejections: Rejection[],
): CapabilityGrantPolicy["allowedPrefetchHosts"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return rejectFound(
      raw,
      path,
      {
        expected: `a list of up to ${MAX_ALLOWED_PREFETCH_HOSTS} distinct lowercase HTTPS hostnames`,
        fix: 'write public lowercase hostnames such as ["docs.example.com"] in square brackets, or delete the setting',
        notAFix: DEFAULT_THEN_APPLIES,
        code: "invalid-array",
      },
      rejections,
    );
  }
  if (raw.length > MAX_ALLOWED_PREFETCH_HOSTS) {
    return rejectFound(
      raw,
      path,
      {
        expected: `at most ${MAX_ALLOWED_PREFETCH_HOSTS} distinct lowercase HTTPS hostnames`,
        fix: `keep at most ${MAX_ALLOWED_PREFETCH_HOSTS} entries`,
        notAFix: DEFAULT_THEN_APPLIES,
        code: "invalid-array",
      },
      rejections,
    );
  }
  if (rejectRepeatedItem(raw, path, rejections)) {
    return undefined;
  }
  const hosts: string[] = [];
  for (const [index, entry] of raw.entries()) {
    if (isValidAllowedPrefetchHost(entry)) {
      hosts.push(entry);
    } else {
      rejectFound(
        entry,
        `${path}[${index}]`,
        {
          expected:
            "a lowercase HTTPS hostname without scheme, port, path, wildcard, IP literal, or internal suffix",
          fix: 'write a public lowercase FQDN such as "docs.example.com"',
          notAFix: "using wildcards, IP addresses, localhost, or internal domains",
          code: "invalid-string",
        },
        rejections,
      );
    }
  }
  return hosts;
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

function parseSingleCapability(
  id: string,
  entry: unknown,
  rejections: Rejection[],
): CapabilityGrantPolicy | undefined {
  const path = `capabilities.${id}`;
  if (!acceptsObject(entry, path, "capability", rejections)) return undefined;
  const allowedKeys = id === "ad-hoc-agent" ? AD_HOC_AGENT_CAPABILITY_KEYS : CAPABILITY_KEYS;
  rejectUnknownKeys(entry, allowedKeys, path, rejections, "capability property");
  const enabled = readOptionalBoolean(entry, "enabled", path, rejections);
  const allowedEffects = parseAllowedEffects(
    entry.allowedEffects,
    `${path}.allowedEffects`,
    rejections,
  );
  const activities = parseActivities(entry.activities, `${path}.activities`, rejections);
  const allowedPrefetchHosts =
    id === "ad-hoc-agent"
      ? parseAllowedPrefetchHostsConfig(
          entry.allowedPrefetchHosts,
          `${path}.allowedPrefetchHosts`,
          rejections,
        )
      : undefined;
  const allowVerifyShell =
    id === "ad-hoc-agent"
      ? readOptionalBoolean(entry, "allowVerifyShell", path, rejections)
      : undefined;
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(allowedEffects === undefined ? {} : { allowedEffects }),
    ...(activities === undefined ? {} : { activities }),
    ...(allowedPrefetchHosts === undefined ? {} : { allowedPrefetchHosts }),
    ...(allowVerifyShell === undefined ? {} : { allowVerifyShell }),
  };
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
    const parsed = parseSingleCapability(id, entry, rejections);
    if (parsed !== undefined) capabilities.push([id, parsed]);
  }
  return Object.fromEntries(capabilities);
}
