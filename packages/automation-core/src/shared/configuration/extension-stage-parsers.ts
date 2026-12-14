import type {
  ArchitectureScanningConfig,
  MutationPartitionRule,
  MutationTestingConfig,
  Rejection,
  StageExecutionConfig,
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

/** Merge optional extension fields from `StageExecutionConfig` onto `StagePolicyEntry`. */
export function pickStageExtensionPolicyFields(
  execConfig: StageExecutionConfig,
  prevPolicy: StagePolicyEntry,
): Partial<StagePolicyEntry> {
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
