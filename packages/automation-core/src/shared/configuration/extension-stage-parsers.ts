import { readOptionalStringArray } from "./list-readers.ts";
import { movedSettingMessage } from "./review-policy.ts";
import type {
  ArchitectureScanningConfig,
  IncrementalFollowUpMode,
  Rejection,
  StageExecutionConfig,
  StageIncrementalConfig,
  StagePolicyEntry,
} from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  readOptionalBoolean,
  readOptionalEnumValue,
  readOptionalInteger,
  readOptionalString,
  rejectKeysOutside,
  unknownKeyMessage,
} from "./validators.ts";

export const ARCHITECTURE_KEYS = [
  "maxOpenIssues",
  "maxProposalsPerRun",
  "cadenceDays",
  "labels",
  "telemetrySummaryEnabled",
  "telemetrySummaryPath",
  "sealPublicKey",
] as const satisfies readonly (keyof ArchitectureScanningConfig)[];

export function parseArchitectureStageConfig(
  raw: Readonly<Record<string, unknown>>,
  pathPrefix: string,
  rejections: Rejection[],
  base: ArchitectureScanningConfig = {},
): ArchitectureScanningConfig {
  const maxOpenIssues =
    readOptionalInteger(raw, "maxOpenIssues", pathPrefix, rejections, { min: 1, max: 100 }) ??
    base.maxOpenIssues;
  const maxProposalsPerRun =
    readOptionalInteger(raw, "maxProposalsPerRun", pathPrefix, rejections, { min: 1, max: 50 }) ??
    base.maxProposalsPerRun;
  const cadenceDays =
    readOptionalInteger(raw, "cadenceDays", pathPrefix, rejections, { min: 1, max: 365 }) ??
    base.cadenceDays;
  const labels = readOptionalStringArray(raw, "labels", pathPrefix, rejections) ?? base.labels;
  const telemetrySummaryEnabled =
    readOptionalBoolean(raw, "telemetrySummaryEnabled", pathPrefix, rejections) ??
    base.telemetrySummaryEnabled;
  const telemetrySummaryPath =
    readOptionalString(raw, "telemetrySummaryPath", pathPrefix, rejections) ??
    base.telemetrySummaryPath;
  const sealPublicKey =
    readOptionalString(raw, "sealPublicKey", pathPrefix, rejections) ?? base.sealPublicKey;

  return {
    ...(maxOpenIssues === undefined ? {} : { maxOpenIssues }),
    ...(maxProposalsPerRun === undefined ? {} : { maxProposalsPerRun }),
    ...(cadenceDays === undefined ? {} : { cadenceDays }),
    ...(labels === undefined ? {} : { labels }),
    ...(telemetrySummaryEnabled === undefined ? {} : { telemetrySummaryEnabled }),
    ...(telemetrySummaryPath === undefined ? {} : { telemetrySummaryPath }),
    ...(sealPublicKey === undefined ? {} : { sealPublicKey }),
  };
}

const INCREMENTAL_FOLLOW_UP_MODES: readonly IncrementalFollowUpMode[] = [
  "full",
  "delta-focused",
  "blocking-only",
];

const INCREMENTAL_KNOWN_KEYS = new Set([
  "enabled",
  "partitionCache",
  "carryForwardSecurityOnNonSensitiveDelta",
  "allowTestOnlyDelta",
  "followUpMode",
]);

export const DEFAULT_STAGE_INCREMENTAL_CONFIG: StageIncrementalConfig = Object.freeze({
  enabled: true,
  partitionCache: true,
  carryForwardSecurityOnNonSensitiveDelta: true,
  allowTestOnlyDelta: false,
  followUpMode: "delta-focused",
});

export function parseStageIncrementalConfig(
  raw: unknown,
  pathPrefix: string,
  rejections: Rejection[],
  base?: StageIncrementalConfig,
): StageIncrementalConfig | undefined {
  if (raw === undefined) return base;
  const incPath = `${pathPrefix}.incremental`;
  if (!acceptsObject(raw, incPath, "incremental", rejections)) return base;
  rejectKeysOutside(
    raw,
    INCREMENTAL_KNOWN_KEYS,
    incPath,
    rejections,
    (key) => movedSettingMessage(key) ?? unknownKeyMessage("incremental option", key),
  );
  const fallback = base ?? DEFAULT_STAGE_INCREMENTAL_CONFIG;
  return Object.freeze({
    enabled: readOptionalBoolean(raw, "enabled", incPath, rejections) ?? fallback.enabled,
    partitionCache:
      readOptionalBoolean(raw, "partitionCache", incPath, rejections) ?? fallback.partitionCache,
    carryForwardSecurityOnNonSensitiveDelta:
      readOptionalBoolean(raw, "carryForwardSecurityOnNonSensitiveDelta", incPath, rejections) ??
      fallback.carryForwardSecurityOnNonSensitiveDelta,
    allowTestOnlyDelta:
      readOptionalBoolean(raw, "allowTestOnlyDelta", incPath, rejections) ??
      fallback.allowTestOnlyDelta,
    followUpMode:
      readOptionalEnumValue(
        raw.followUpMode,
        `${incPath}.followUpMode`,
        {
          allowed: INCREMENTAL_FOLLOW_UP_MODES,
          label: "incremental followUpMode",
          notAFix: DEFAULT_THEN_APPLIES,
        },
        rejections,
      ) ?? fallback.followUpMode,
  });
}

const STAGE_POLICY_FIELDS = [
  "escalateOn",
  "skipPaths",
  "incremental",
  "semanticClassifier",
  "maxOpenIssues",
  "maxProposalsPerRun",
  "cadenceDays",
  "labels",
  "telemetrySummaryEnabled",
  "telemetrySummaryPath",
  "sealPublicKey",
] as const satisfies readonly (keyof StageExecutionConfig & keyof StagePolicyEntry)[];

export function pickStageExtensionPolicyFields(
  execConfig: StageExecutionConfig,
  prevPolicy: StagePolicyEntry,
): Partial<StagePolicyEntry> {
  return Object.fromEntries(
    STAGE_POLICY_FIELDS.map((key) => [key, execConfig[key] ?? prevPolicy[key]]).filter(
      ([, value]) => value !== undefined,
    ),
  );
}
