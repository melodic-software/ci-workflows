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
  isPlainObject,
  readOptionalBoolean,
  readOptionalPositiveInt,
  readOptionalString,
  readOptionalStringArray,
} from "./validators.ts";

function parsePartitionRules(
  rawRules: unknown,
  pathPrefix: string,
  rejections: Rejection[],
): readonly MutationPartitionRule[] | undefined {
  if (rawRules === undefined) {
    return undefined;
  }
  if (!Array.isArray(rawRules)) {
    rejections.push({
      path: `${pathPrefix}.partitionRules`,
      message: "Expected partitionRules array",
      code: "invalid-array",
    });
    return undefined;
  }
  const rules: MutationPartitionRule[] = [];
  for (let index = 0; index < rawRules.length; index += 1) {
    const item = rawRules[index];
    const itemPath = `${pathPrefix}.partitionRules[${index}]`;
    if (!isPlainObject(item)) {
      rejections.push({
        path: itemPath,
        message: "Expected partition rule object",
        code: "invalid-object",
      });
      continue;
    }
    const paths = readOptionalStringArray(item, "paths", itemPath, rejections);
    if (paths === undefined || paths.length === 0) {
      rejections.push({
        path: `${itemPath}.paths`,
        message: "Partition rule requires non-empty paths array",
        code: "missing-required-field",
      });
      continue;
    }
    const name = readOptionalString(item, "name", itemPath, rejections);
    const excludePaths = readOptionalStringArray(
      item,
      "excludePaths",
      itemPath,
      rejections,
    );
    const setupCommand = readOptionalString(
      item,
      "setupCommand",
      itemPath,
      rejections,
    );
    const coveringTestCommand = readOptionalString(
      item,
      "coveringTestCommand",
      itemPath,
      rejections,
    );
    const maxMutants = readOptionalPositiveInt(
      item,
      "maxMutants",
      itemPath,
      rejections,
      1,
    );
    rules.push({
      ...(name === undefined ? {} : { name }),
      paths,
      ...(excludePaths === undefined ? {} : { excludePaths }),
      ...(setupCommand === undefined ? {} : { setupCommand }),
      ...(coveringTestCommand === undefined ? {} : { coveringTestCommand }),
      ...(maxMutants === undefined ? {} : { maxMutants }),
    });
  }
  return rules;
}

/** Parse mutation check or stage configuration properties. */
export function parseMutationTestingConfig(
  raw: unknown,
  pathPrefix: string,
  rejections: Rejection[],
  base: MutationTestingConfig = {},
): MutationTestingConfig | undefined {
  if (raw === undefined) {
    return Object.keys(base).length === 0 ? undefined : base;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: pathPrefix,
      message: "Expected mutation configuration object",
      code: "invalid-object",
    });
    return undefined;
  }
  const setupCommand =
    readOptionalString(raw, "setupCommand", pathPrefix, rejections) ??
    base.setupCommand;
  const coveringTestCommand =
    readOptionalString(raw, "coveringTestCommand", pathPrefix, rejections) ??
    base.coveringTestCommand;
  const mutateGlobs =
    readOptionalStringArray(raw, "mutateGlobs", pathPrefix, rejections) ??
    base.mutateGlobs;
  const excludePaths =
    readOptionalStringArray(raw, "excludePaths", pathPrefix, rejections) ??
    base.excludePaths;
  const partitionRules =
    parsePartitionRules(raw.partitionRules, pathPrefix, rejections) ??
    base.partitionRules;
  const maxMutants =
    readOptionalPositiveInt(raw, "maxMutants", pathPrefix, rejections, 1) ??
    base.maxMutants;
  const maxMutantsPerPartition =
    readOptionalPositiveInt(
      raw,
      "maxMutantsPerPartition",
      pathPrefix,
      rejections,
      1,
    ) ?? base.maxMutantsPerPartition;
  const timeoutMs =
    readOptionalPositiveInt(raw, "timeoutMs", pathPrefix, rejections, 1000) ??
    base.timeoutMs;

  return {
    ...(setupCommand === undefined ? {} : { setupCommand }),
    ...(coveringTestCommand === undefined ? {} : { coveringTestCommand }),
    ...(mutateGlobs === undefined ? {} : { mutateGlobs }),
    ...(excludePaths === undefined ? {} : { excludePaths }),
    ...(partitionRules === undefined ? {} : { partitionRules }),
    ...(maxMutants === undefined ? {} : { maxMutants }),
    ...(maxMutantsPerPartition === undefined ? {} : { maxMutantsPerPartition }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/** Parse optional architecture-scanning stage configuration properties. */
export function parseArchitectureStageConfig(
  raw: Readonly<Record<string, unknown>>,
  pathPrefix: string,
  rejections: Rejection[],
  base: ArchitectureScanningConfig = {},
): ArchitectureScanningConfig {
  const maxOpenIssues =
    readOptionalPositiveInt(raw, "maxOpenIssues", pathPrefix, rejections, 1) ??
    base.maxOpenIssues;
  const maxProposalsPerRun =
    readOptionalPositiveInt(
      raw,
      "maxProposalsPerRun",
      pathPrefix,
      rejections,
      1,
    ) ?? base.maxProposalsPerRun;
  const cadenceDays =
    readOptionalPositiveInt(raw, "cadenceDays", pathPrefix, rejections, 1) ??
    base.cadenceDays;
  const labels =
    readOptionalStringArray(raw, "labels", pathPrefix, rejections) ??
    base.labels;
  const telemetrySummaryEnabled =
    readOptionalBoolean(
      raw,
      "telemetrySummaryEnabled",
      pathPrefix,
      rejections,
    ) ?? base.telemetrySummaryEnabled;
  const telemetrySummaryPath =
    readOptionalString(raw, "telemetrySummaryPath", pathPrefix, rejections) ??
    base.telemetrySummaryPath;
  const sealPublicKey =
    readOptionalString(raw, "sealPublicKey", pathPrefix, rejections) ??
    base.sealPublicKey;

  return {
    ...(maxOpenIssues === undefined ? {} : { maxOpenIssues }),
    ...(maxProposalsPerRun === undefined ? {} : { maxProposalsPerRun }),
    ...(cadenceDays === undefined ? {} : { cadenceDays }),
    ...(labels === undefined ? {} : { labels }),
    ...(telemetrySummaryEnabled === undefined
      ? {}
      : { telemetrySummaryEnabled }),
    ...(telemetrySummaryPath === undefined ? {} : { telemetrySummaryPath }),
    ...(sealPublicKey === undefined ? {} : { sealPublicKey }),
  };
}

const INCREMENTAL_FOLLOW_UP_MODES = new Set<IncrementalFollowUpMode>([
  "full",
  "delta-focused",
  "blocking-only",
]);

const INCREMENTAL_KNOWN_KEYS = new Set([
  "enabled",
  "partitionCache",
  "carryForwardSecurityOnNonSensitiveDelta",
  "allowTestOnlyDelta",
  "followUpMode",
  "convergeAfterRound",
]);

export const DEFAULT_STAGE_INCREMENTAL_CONFIG: StageIncrementalConfig =
  Object.freeze({
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });

function rejectUnknownIncrementalKeys(
  raw: Readonly<Record<string, unknown>>,
  incPath: string,
  rejections: Rejection[],
): void {
  for (const key of Object.keys(raw)) {
    if (!INCREMENTAL_KNOWN_KEYS.has(key)) {
      rejections.push({
        path: `${incPath}.${key}`,
        message: `Unknown incremental option "${key}"`,
        code: "unknown-property",
      });
    }
  }
}

function parseIncrementalFollowUpMode(
  raw: Readonly<Record<string, unknown>>,
  incPath: string,
  fallback: IncrementalFollowUpMode,
  rejections: Rejection[],
): IncrementalFollowUpMode {
  const followUpModeRaw = readOptionalString(
    raw,
    "followUpMode",
    incPath,
    rejections,
  );
  if (followUpModeRaw === undefined) return fallback;
  if (
    INCREMENTAL_FOLLOW_UP_MODES.has(followUpModeRaw as IncrementalFollowUpMode)
  ) {
    return followUpModeRaw as IncrementalFollowUpMode;
  }
  rejections.push({
    path: `${incPath}.followUpMode`,
    message: `Invalid incremental followUpMode "${followUpModeRaw}"`,
    code: "invalid-enum",
  });
  return fallback;
}

/** Parse optional incremental PR review stage configuration properties. */
export function parseStageIncrementalConfig(
  raw: unknown,
  pathPrefix: string,
  rejections: Rejection[],
  base?: StageIncrementalConfig,
): StageIncrementalConfig | undefined {
  if (raw === undefined) return base;
  const incPath = `${pathPrefix}.incremental`;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: incPath,
      message: "Expected incremental configuration object",
      code: "invalid-object",
    });
    return base;
  }
  rejectUnknownIncrementalKeys(raw, incPath, rejections);
  const fallback = base ?? DEFAULT_STAGE_INCREMENTAL_CONFIG;
  const convergeAfterRound =
    readOptionalPositiveInt(
      raw,
      "convergeAfterRound",
      incPath,
      rejections,
      1,
    ) ?? fallback.convergeAfterRound;
  if (convergeAfterRound > 20) {
    rejections.push({
      path: `${incPath}.convergeAfterRound`,
      message: "convergeAfterRound must be <= 20",
      code: "out-of-range",
    });
  }
  return Object.freeze({
    enabled:
      readOptionalBoolean(raw, "enabled", incPath, rejections) ??
      fallback.enabled,
    partitionCache:
      readOptionalBoolean(raw, "partitionCache", incPath, rejections) ??
      fallback.partitionCache,
    carryForwardSecurityOnNonSensitiveDelta:
      readOptionalBoolean(
        raw,
        "carryForwardSecurityOnNonSensitiveDelta",
        incPath,
        rejections,
      ) ?? fallback.carryForwardSecurityOnNonSensitiveDelta,
    allowTestOnlyDelta:
      readOptionalBoolean(raw, "allowTestOnlyDelta", incPath, rejections) ??
      fallback.allowTestOnlyDelta,
    followUpMode: parseIncrementalFollowUpMode(
      raw,
      incPath,
      fallback.followUpMode,
      rejections,
    ),
    convergeAfterRound: Math.min(20, convergeAfterRound),
  });
}

/** Merge optional extension fields from `StageExecutionConfig` onto `StagePolicyEntry`. */
export function pickStageExtensionPolicyFields(
  execConfig: StageExecutionConfig,
  prevPolicy: StagePolicyEntry,
): Partial<StagePolicyEntry> {
  const incremental = execConfig.incremental ?? prevPolicy.incremental;
  const semanticClassifier =
    execConfig.semanticClassifier ?? prevPolicy.semanticClassifier;
  const setupCommand = execConfig.setupCommand ?? prevPolicy.setupCommand;
  const coveringTestCommand =
    execConfig.coveringTestCommand ?? prevPolicy.coveringTestCommand;
  const mutateGlobs = execConfig.mutateGlobs ?? prevPolicy.mutateGlobs;
  const excludePaths = execConfig.excludePaths ?? prevPolicy.excludePaths;
  const partitionRules = execConfig.partitionRules ?? prevPolicy.partitionRules;
  const maxMutants = execConfig.maxMutants ?? prevPolicy.maxMutants;
  const maxMutantsPerPartition =
    execConfig.maxMutantsPerPartition ?? prevPolicy.maxMutantsPerPartition;
  const timeoutMs = execConfig.timeoutMs ?? prevPolicy.timeoutMs;
  const maxOpenIssues = execConfig.maxOpenIssues ?? prevPolicy.maxOpenIssues;
  const maxProposalsPerRun =
    execConfig.maxProposalsPerRun ?? prevPolicy.maxProposalsPerRun;
  const cadenceDays = execConfig.cadenceDays ?? prevPolicy.cadenceDays;
  const labels = execConfig.labels ?? prevPolicy.labels;
  const telemetrySummaryEnabled =
    execConfig.telemetrySummaryEnabled ?? prevPolicy.telemetrySummaryEnabled;
  const telemetrySummaryPath =
    execConfig.telemetrySummaryPath ?? prevPolicy.telemetrySummaryPath;
  const sealPublicKey = execConfig.sealPublicKey ?? prevPolicy.sealPublicKey;

  return {
    ...(incremental === undefined ? {} : { incremental }),
    ...(semanticClassifier === undefined ? {} : { semanticClassifier }),
    ...(setupCommand === undefined ? {} : { setupCommand }),
    ...(coveringTestCommand === undefined ? {} : { coveringTestCommand }),
    ...(mutateGlobs === undefined ? {} : { mutateGlobs }),
    ...(excludePaths === undefined ? {} : { excludePaths }),
    ...(partitionRules === undefined ? {} : { partitionRules }),
    ...(maxMutants === undefined ? {} : { maxMutants }),
    ...(maxMutantsPerPartition === undefined ? {} : { maxMutantsPerPartition }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxOpenIssues === undefined ? {} : { maxOpenIssues }),
    ...(maxProposalsPerRun === undefined ? {} : { maxProposalsPerRun }),
    ...(cadenceDays === undefined ? {} : { cadenceDays }),
    ...(labels === undefined ? {} : { labels }),
    ...(telemetrySummaryEnabled === undefined
      ? {}
      : { telemetrySummaryEnabled }),
    ...(telemetrySummaryPath === undefined ? {} : { telemetrySummaryPath }),
    ...(sealPublicKey === undefined ? {} : { sealPublicKey }),
  };
}
