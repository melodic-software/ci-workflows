import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { readOptionalStringArray } from "./list-readers.ts";
import type { GardeningConfig, Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  acceptsObject,
  readObject,
  readOptionalBoolean,
  readOptionalInteger,
  readShapedText,
  rejectUnknownKeys,
} from "./validators.ts";

const INVESTIGATION_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "branchPrefix",
] satisfies (keyof ResolvedAutomationConfig["investigation"])[]);

const DISCOVERY_KEYS: ReadonlySet<string> = new Set([
  "crossRepoRead",
] satisfies (keyof ResolvedAutomationConfig["discovery"])[]);

const EVIDENCE_KEYS: ReadonlySet<string> = new Set([
  "retentionDays",
  "retentionDaysAfterClose",
] satisfies (keyof ResolvedAutomationConfig["evidence"])[]);

const PREVIEWS_KEYS: ReadonlySet<string> = new Set([
  "retentionDaysAfterClose",
] satisfies (keyof ResolvedAutomationConfig["previews"])[]);

const GARDENING_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "maxOpenPrs",
  "excludePaths",
] satisfies (keyof GardeningConfig)[]);

const BRANCH_PREFIX = {
  pattern: /^[a-z0-9][a-z0-9/_-]{0,63}$/u,
  description:
    'a branch prefix of at most 64 lower-case letters, digits, "/", "_" and "-" that starts with a letter or digit',
};

const IMPLEMENTATION_KEYS: ReadonlySet<string> = new Set([
  "inlineRefine",
] satisfies (keyof ResolvedAutomationConfig["implementation"])[]);

const INLINE_REFINE_KEYS: ReadonlySet<string> = new Set([
  "enabled",
] satisfies (keyof ResolvedAutomationConfig["implementation"]["inlineRefine"])[]);

export function parseInvestigationConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["investigation"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.investigation;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "investigation", "investigation", rejections)) return defaults;
  rejectUnknownKeys(raw, INVESTIGATION_KEYS, "investigation", rejections, "investigation property");
  return {
    enabled: readOptionalBoolean(raw, "enabled", "investigation", rejections) ?? defaults.enabled,
    branchPrefix:
      readShapedText(raw.branchPrefix, "investigation.branchPrefix", BRANCH_PREFIX, rejections) ??
      defaults.branchPrefix,
  };
}

export function parseDiscoveryConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["discovery"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.discovery;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "discovery", "discovery", rejections)) return defaults;
  rejectUnknownKeys(raw, DISCOVERY_KEYS, "discovery", rejections, "discovery property");
  return {
    crossRepoRead:
      readOptionalBoolean(raw, "crossRepoRead", "discovery", rejections) ?? defaults.crossRepoRead,
  };
}

export function parseEvidenceConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["evidence"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.evidence;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "evidence", "evidence", rejections)) return defaults;
  rejectUnknownKeys(raw, EVIDENCE_KEYS, "evidence", rejections, "evidence property");
  return {
    retentionDays:
      readOptionalInteger(raw, "retentionDays", "evidence", rejections, { min: 1, max: 90 }) ??
      defaults.retentionDays,
    retentionDaysAfterClose:
      readOptionalInteger(raw, "retentionDaysAfterClose", "evidence", rejections, {
        min: 0,
        max: 90,
      }) ?? defaults.retentionDaysAfterClose,
  };
}

export function parsePreviewsConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["previews"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.previews;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "previews", "previews", rejections)) return defaults;
  rejectUnknownKeys(raw, PREVIEWS_KEYS, "previews", rejections, "previews property");
  return {
    retentionDaysAfterClose:
      readOptionalInteger(raw, "retentionDaysAfterClose", "previews", rejections, {
        min: 0,
        max: 90,
      }) ?? defaults.retentionDaysAfterClose,
  };
}

export function parseGardeningConfig(
  raw: unknown,
  rejections: Rejection[],
): GardeningConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!acceptsObject(raw, "gardening", "gardening", rejections)) return undefined;
  rejectUnknownKeys(raw, GARDENING_KEYS, "gardening", rejections, "gardening property");
  const maxOpenPrs = readOptionalInteger(raw, "maxOpenPrs", "gardening", rejections, {
    min: 0,
    max: 20,
  });
  return {
    enabled: readOptionalBoolean(raw, "enabled", "gardening", rejections) ?? false,
    ...(maxOpenPrs === undefined ? {} : { maxOpenPrs }),
    excludePaths: readOptionalStringArray(raw, "excludePaths", "gardening", rejections) ?? [],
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
  const implementation = readObject(raw, "implementation", "implementation", rejections);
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
        readOptionalBoolean(inlineRefine, "enabled", "implementation.inlineRefine", rejections) ??
        defaults.inlineRefine.enabled,
    },
  };
}
