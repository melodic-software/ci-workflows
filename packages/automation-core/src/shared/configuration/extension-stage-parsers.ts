import { omitUndefined } from "#shared/kernel/index.ts";

import { acceptsList, readOptionalStringArray } from "./list-readers.ts";
import type {
  ArchitectureScanningConfig,
  IncrementalFollowUpMode,
  MutationPartitionRule,
  MutationTestingConfig,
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
  rejectUnknownKeys,
} from "./validators.ts";

const PARTITION_RULE_KEYS: ReadonlySet<string> = new Set([
  "name",
  "paths",
  "excludePaths",
  "setupCommand",
  "coveringTestCommand",
  "maxMutants",
] satisfies (keyof MutationPartitionRule)[]);

export const MUTATION_KEYS = [
  "setupCommand",
  "coveringTestCommand",
  "mutateGlobs",
  "excludePaths",
  "partitionRules",
  "maxMutants",
  "maxMutantsPerPartition",
  "timeoutMs",
] as const satisfies readonly (keyof MutationTestingConfig)[];

export const ARCHITECTURE_KEYS = [
  "maxOpenIssues",
  "maxProposalsPerRun",
  "cadenceDays",
  "labels",
  "telemetrySummaryEnabled",
  "telemetrySummaryPath",
  "sealPublicKey",
] as const satisfies readonly (keyof ArchitectureScanningConfig)[];

const MAX_MUTANTS_RANGE = { min: 1, max: 500 };

function parsePartitionRule(
  item: unknown,
  itemPath: string,
  rejections: Rejection[],
): MutationPartitionRule | undefined {
  if (!acceptsObject(item, itemPath, "partition rule", rejections)) return undefined;
  rejectUnknownKeys(item, PARTITION_RULE_KEYS, itemPath, rejections, "partition rule property");
  if (item.paths === undefined) {
    rejections.push({
      path: `${itemPath}.paths`,
      message:
        "Expected the paths of this partition rule, found nothing. Fix: list the globs it covers. Not a fix: a glob that matches no file",
      code: "missing-required-field",
    });
    return undefined;
  }
  const paths = readOptionalStringArray(item, "paths", itemPath, rejections, { minItems: 1 });
  if (paths === undefined) return undefined;
  const readText = (key: string) => readOptionalString(item, key, itemPath, rejections);
  return omitUndefined({
    name: readText("name"),
    paths,
    excludePaths: readOptionalStringArray(item, "excludePaths", itemPath, rejections),
    setupCommand: readText("setupCommand"),
    coveringTestCommand: readText("coveringTestCommand"),
    maxMutants: readOptionalInteger(item, "maxMutants", itemPath, rejections, MAX_MUTANTS_RANGE),
  });
}

function parsePartitionRules(
  rawRules: unknown,
  pathPrefix: string,
  rejections: Rejection[],
): readonly MutationPartitionRule[] | undefined {
  if (rawRules === undefined) return undefined;
  const rulesPath = `${pathPrefix}.partitionRules`;
  if (!acceptsList(rawRules, rulesPath, "partition rules", rejections)) return undefined;
  return rawRules
    .map((item, index) => parsePartitionRule(item, `${rulesPath}[${index}]`, rejections))
    .filter((rule) => rule !== undefined);
}

export function parseMutationTestingConfig(
  raw: unknown,
  pathPrefix: string,
  rejections: Rejection[],
  base: MutationTestingConfig = {},
): MutationTestingConfig | undefined {
  if (raw === undefined) {
    return Object.keys(base).length === 0 ? undefined : base;
  }
  if (!acceptsObject(raw, pathPrefix, "mutation settings", rejections)) return undefined;
  const readText = (key: string) => readOptionalString(raw, key, pathPrefix, rejections);
  const readGlobs = (key: string) => readOptionalStringArray(raw, key, pathPrefix, rejections);
  const readInteger = (key: string, bounds: { min: number; max: number }) =>
    readOptionalInteger(raw, key, pathPrefix, rejections, bounds);
  const own: MutationTestingConfig = {
    setupCommand: readText("setupCommand"),
    coveringTestCommand: readText("coveringTestCommand"),
    mutateGlobs: readGlobs("mutateGlobs"),
    excludePaths: readGlobs("excludePaths"),
    partitionRules: parsePartitionRules(raw.partitionRules, pathPrefix, rejections),
    maxMutants: readInteger("maxMutants", MAX_MUTANTS_RANGE),
    maxMutantsPerPartition: readInteger("maxMutantsPerPartition", { min: 1, max: 100 }),
    timeoutMs: readInteger("timeoutMs", { min: 1000, max: 1800000 }),
  };
  return Object.fromEntries(
    MUTATION_KEYS.map((key) => [key, own[key] ?? base[key]]).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

export function parseArchitectureStageConfig(
  raw: Readonly<Record<string, unknown>>,
  pathPrefix: string,
  rejections: Rejection[],
  base: ArchitectureScanningConfig = {},
): ArchitectureScanningConfig {
  const maxOpenIssues =
    readOptionalInteger(raw, "maxOpenIssues", pathPrefix, rejections, {
      min: 1,
      max: 100,
    }) ?? base.maxOpenIssues;
  const maxProposalsPerRun =
    readOptionalInteger(raw, "maxProposalsPerRun", pathPrefix, rejections, {
      min: 1,
      max: 50,
    }) ?? base.maxProposalsPerRun;
  const cadenceDays =
    readOptionalInteger(raw, "cadenceDays", pathPrefix, rejections, {
      min: 1,
      max: 365,
    }) ?? base.cadenceDays;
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
  "convergeAfterRound",
]);

export const DEFAULT_STAGE_INCREMENTAL_CONFIG: StageIncrementalConfig = Object.freeze({
  enabled: true,
  partitionCache: true,
  carryForwardSecurityOnNonSensitiveDelta: true,
  allowTestOnlyDelta: false,
  followUpMode: "delta-focused",
  convergeAfterRound: 2,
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
  rejectUnknownKeys(raw, INCREMENTAL_KNOWN_KEYS, incPath, rejections, "incremental option");
  const fallback = base ?? DEFAULT_STAGE_INCREMENTAL_CONFIG;
  const convergeAfterRound =
    readOptionalInteger(raw, "convergeAfterRound", incPath, rejections, {
      min: 1,
      max: 20,
    }) ?? fallback.convergeAfterRound;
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
    convergeAfterRound,
  });
}

const STAGE_POLICY_FIELDS = [
  "escalateOn",
  "skipPaths",
  "incremental",
  "semanticClassifier",
  "activeAuthorCooldownMinutes",
  "setupCommand",
  "coveringTestCommand",
  "mutateGlobs",
  "excludePaths",
  "partitionRules",
  "maxMutants",
  "maxMutantsPerPartition",
  "timeoutMs",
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
