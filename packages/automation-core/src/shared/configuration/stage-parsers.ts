import { EFFORT_ESCALATION, normalizeCapabilityTier } from "./catalog.ts";
import {
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_STAGE_ROUTING,
} from "./defaults.ts";
import {
  parseArchitectureStageConfig,
  parseMutationTestingConfig,
  parseStageIncrementalConfig,
  pickStageExtensionPolicyFields,
} from "./extension-stage-parsers.ts";
import {
  validateStageEscalation,
  validateStageModel,
} from "./routing-policy.ts";
import {
  buildCanonicalExecutionStages,
  normalizeStageKey,
  resolveStageEnabledAndMode,
} from "./stage-normalization.ts";
import type { EffectiveSwitches } from "./switches.ts";
import type {
  CapabilityTier,
  EffortLevel,
  HarnessId,
  Rejection,
  StageExecutionConfig,
  StagePolicyEntry,
  StageProfileConfig,
} from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalPositiveInt,
  readOptionalString,
  readOptionalStringArray,
} from "./validators.ts";

const HARNESS_SET = new Set<HarnessId>([
  "claude-code",
  "codex-cli",
  "gemini-cli",
  "opencode",
  "openai-compatible-http",
]);

const STAGE_MODES = new Set<NonNullable<StagePolicyEntry["mode"]>>([
  "off",
  "advisory",
  "enforcing",
  "deterministic",
  "tiered",
  "llm",
]);

function parseStageMode(
  raw: unknown,
  path: string,
  rejections: Rejection[],
): StagePolicyEntry["mode"] {
  if (typeof raw !== "string") {
    return undefined;
  }
  if (STAGE_MODES.has(raw as NonNullable<StagePolicyEntry["mode"]>)) {
    return raw as NonNullable<StagePolicyEntry["mode"]>;
  }
  rejections.push({
    path,
    message: `Invalid stage mode "${raw}"`,
    code: "invalid-enum",
  });
  return undefined;
}

function parseStageProfile(
  raw: unknown,
  fallbackTier: CapabilityTier | undefined,
  path: string,
  rejections: Rejection[],
): StageProfileConfig | undefined {
  if (raw === undefined && fallbackTier === undefined) {
    return undefined;
  }
  const obj = isPlainObject(raw) ? raw : {};
  const tierRaw =
    readOptionalString(obj, "capabilityTier", path, rejections) ?? fallbackTier;
  let capabilityTier: CapabilityTier | undefined;
  if (tierRaw !== undefined) {
    capabilityTier = normalizeCapabilityTier(tierRaw);
    if (capabilityTier === undefined) {
      rejections.push({
        path: `${path}.capabilityTier`,
        message: "Invalid capability tier",
        code: "invalid-enum",
      });
    }
  }
  const workload = readOptionalString(obj, "workload", path, rejections);
  return {
    ...(capabilityTier === undefined ? {} : { capabilityTier }),
    ...(workload === undefined ? {} : { workload }),
  };
}

/** Parse one `StageExecutionConfig` entry cleanly. */
export function parseSingleExecutionStage(
  stageId: string,
  rawStage: unknown,
  base: StageExecutionConfig,
  rejections: Rejection[],
): StageExecutionConfig {
  const path = `stages.${stageId}`;
  if (!isPlainObject(rawStage)) {
    rejections.push({
      path,
      message: "Expected stage object",
      code: "invalid-object",
    });
    return base;
  }
  const { enabled, mode } = resolveStageEnabledAndMode({
    rawStage,
    base,
    path,
    parseMode: parseStageMode,
    rejections,
  });
  const legacyTierRaw = readOptionalString(rawStage, "tier", path, rejections);
  const legacyTier =
    legacyTierRaw === undefined
      ? undefined
      : normalizeCapabilityTier(legacyTierRaw);
  if (legacyTierRaw !== undefined && legacyTier === undefined) {
    rejections.push({
      path: `${path}.tier`,
      message: "Invalid tier",
      code: "invalid-enum",
    });
  }
  const profile =
    parseStageProfile(
      rawStage.profile,
      legacyTier ?? base.profile?.capabilityTier,
      `${path}.profile`,
      rejections,
    ) ?? base.profile;
  const effortRaw = readOptionalString(rawStage, "effort", path, rejections);
  let effort = base.effort;
  if (effortRaw !== undefined) {
    if (EFFORT_ESCALATION.includes(effortRaw as EffortLevel)) {
      effort = effortRaw as EffortLevel;
    } else {
      rejections.push({
        path: `${path}.effort`,
        message: "Invalid effort",
        code: "invalid-enum",
      });
    }
  }
  const escalationEffortRaw = readOptionalString(
    rawStage,
    "escalationEffort",
    path,
    rejections,
  );
  let escalationEffort = base.escalationEffort;
  if (escalationEffortRaw !== undefined) {
    if (EFFORT_ESCALATION.includes(escalationEffortRaw as EffortLevel)) {
      escalationEffort = escalationEffortRaw as EffortLevel;
    } else {
      rejections.push({
        path: `${path}.escalationEffort`,
        message: "Invalid escalationEffort",
        code: "invalid-enum",
      });
    }
  }
  const provider =
    readOptionalString(rawStage, "provider", path, rejections) ?? base.provider;
  const command =
    readOptionalStringArray(rawStage, "command", path, rejections) ??
    base.command;
  const prompt =
    readOptionalString(rawStage, "prompt", path, rejections) ?? base.prompt;
  const model =
    readOptionalString(rawStage, "model", path, rejections) ?? base.model;
  const maxTurns =
    readOptionalPositiveInt(rawStage, "maxTurns", path, rejections, 1) ??
    base.maxTurns;
  const harnessRaw = readOptionalString(rawStage, "harness", path, rejections);
  let harness = base.harness;
  if (harnessRaw !== undefined) {
    if (HARNESS_SET.has(harnessRaw as HarnessId)) {
      harness = harnessRaw as HarnessId;
    } else {
      rejections.push({
        path: `${path}.harness`,
        message: "Unknown harness",
        code: "invalid-enum",
      });
    }
  }
  const skipPaths =
    readOptionalStringArray(rawStage, "skipPaths", path, rejections) ??
    base.skipPaths;
  const escalateOn =
    readOptionalStringArray(rawStage, "escalateOn", path, rejections) ??
    base.escalateOn;
  const prePushSimplify =
    readOptionalBoolean(rawStage, "prePushSimplify", path, rejections) ??
    base.prePushSimplify;
  const incremental = parseStageIncrementalConfig(
    rawStage.incremental,
    path,
    rejections,
    base.incremental,
  );
  const mutationExt = parseMutationTestingConfig(rawStage, path, rejections, {
    ...(base.setupCommand === undefined
      ? {}
      : { setupCommand: base.setupCommand }),
    ...(base.coveringTestCommand === undefined
      ? {}
      : { coveringTestCommand: base.coveringTestCommand }),
    ...(base.mutateGlobs === undefined
      ? {}
      : { mutateGlobs: base.mutateGlobs }),
    ...(base.excludePaths === undefined
      ? {}
      : { excludePaths: base.excludePaths }),
    ...(base.partitionRules === undefined
      ? {}
      : { partitionRules: base.partitionRules }),
    ...(base.maxMutants === undefined ? {} : { maxMutants: base.maxMutants }),
    ...(base.maxMutantsPerPartition === undefined
      ? {}
      : { maxMutantsPerPartition: base.maxMutantsPerPartition }),
    ...(base.timeoutMs === undefined ? {} : { timeoutMs: base.timeoutMs }),
  });
  const archExt = parseArchitectureStageConfig(rawStage, path, rejections, {
    ...(base.maxOpenIssues === undefined
      ? {}
      : { maxOpenIssues: base.maxOpenIssues }),
    ...(base.maxProposalsPerRun === undefined
      ? {}
      : { maxProposalsPerRun: base.maxProposalsPerRun }),
    ...(base.cadenceDays === undefined
      ? {}
      : { cadenceDays: base.cadenceDays }),
    ...(base.labels === undefined ? {} : { labels: base.labels }),
    ...(base.telemetrySummaryEnabled === undefined
      ? {}
      : { telemetrySummaryEnabled: base.telemetrySummaryEnabled }),
    ...(base.telemetrySummaryPath === undefined
      ? {}
      : { telemetrySummaryPath: base.telemetrySummaryPath }),
    ...(base.sealPublicKey === undefined
      ? {}
      : { sealPublicKey: base.sealPublicKey }),
  });

  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(harness === undefined ? {} : { harness }),
    ...(provider === undefined ? {} : { provider }),
    ...(profile === undefined ? {} : { profile }),
    ...(command === undefined ? {} : { command }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(escalationEffort === undefined ? {} : { escalationEffort }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(base.schema === undefined ? {} : { schema: base.schema }),
    ...(mode === undefined ? {} : { mode }),
    ...(escalateOn === undefined ? {} : { escalateOn }),
    ...(skipPaths === undefined ? {} : { skipPaths }),
    ...(incremental === undefined ? {} : { incremental }),
    ...(prePushSimplify === undefined ? {} : { prePushSimplify }),
    ...mutationExt,
    ...archExt,
  };
}

function mergePolicyFromExecution(
  prevPolicy: StagePolicyEntry,
  execConfig: StageExecutionConfig,
): StagePolicyEntry {
  const clearedOffMode =
    Boolean(execConfig.enabled) &&
    execConfig.mode === undefined &&
    prevPolicy.mode === "off";
  const nextMode = clearedOffMode
    ? undefined
    : (execConfig.mode ?? prevPolicy.mode);
  return {
    enabled: execConfig.enabled ?? prevPolicy.enabled,
    ...(nextMode === undefined ? {} : { mode: nextMode }),
    ...(execConfig.escalateOn === undefined
      ? prevPolicy.escalateOn === undefined
        ? {}
        : { escalateOn: prevPolicy.escalateOn }
      : { escalateOn: execConfig.escalateOn }),
    ...(execConfig.skipPaths === undefined
      ? prevPolicy.skipPaths === undefined
        ? {}
        : { skipPaths: prevPolicy.skipPaths }
      : { skipPaths: execConfig.skipPaths }),
    ...pickStageExtensionPolicyFields(execConfig, prevPolicy),
  };
}

/** Parse both `stages` (`StagePolicyEntry`) and stage execution overrides. */
export function parseStageConfigurations(
  rawStages: unknown,
  switches: EffectiveSwitches,
  rejections: Rejection[],
  baseExecutionStages: Readonly<
    Record<string, StageExecutionConfig>
  > = DEFAULT_STAGE_ROUTING,
): {
  readonly policyStages: Readonly<Record<string, StagePolicyEntry>>;
  readonly executionStages: Readonly<Record<string, StageExecutionConfig>>;
} {
  const policyStages: Record<string, StagePolicyEntry> = {
    ...DEFAULT_AUTOMATION_CONFIG.stages,
  };
  const executionStages = buildCanonicalExecutionStages(baseExecutionStages);
  for (const [stageId, execConfig] of Object.entries(baseExecutionStages)) {
    const canonicalId = normalizeStageKey(stageId);
    const prevPolicy = policyStages[canonicalId] ?? { enabled: true };
    policyStages[canonicalId] = mergePolicyFromExecution(
      prevPolicy,
      execConfig,
    );
  }
  if (rawStages === undefined) {
    for (const [stageId, execConfig] of Object.entries(baseExecutionStages)) {
      const canonicalId = normalizeStageKey(stageId);
      validateStageModel(canonicalId, execConfig, switches, rejections);
      validateStageEscalation(canonicalId, execConfig, rejections);
    }
    return { policyStages, executionStages };
  }
  if (!isPlainObject(rawStages)) {
    rejections.push({
      path: "stages",
      message: "Expected stages map object",
      code: "invalid-object",
    });
    return { policyStages, executionStages };
  }
  const overridden = new Set<string>();
  for (const [stageId, rawStage] of Object.entries(rawStages)) {
    const canonicalId = normalizeStageKey(stageId);
    overridden.add(canonicalId);
    const baseExec =
      executionStages[canonicalId] ??
      DEFAULT_STAGE_ROUTING[canonicalId] ??
      DEFAULT_STAGE_ROUTING[stageId] ??
      {};
    const parsedExec = parseSingleExecutionStage(
      stageId,
      rawStage,
      baseExec,
      rejections,
    );
    validateStageModel(canonicalId, parsedExec, switches, rejections);
    validateStageEscalation(canonicalId, parsedExec, rejections);
    executionStages[canonicalId] = parsedExec;

    const prevPolicy = policyStages[canonicalId] ?? { enabled: true };
    policyStages[canonicalId] = mergePolicyFromExecution(
      prevPolicy,
      parsedExec,
    );
  }
  for (const [stageId, execConfig] of Object.entries(baseExecutionStages)) {
    const canonicalId = normalizeStageKey(stageId);
    if (!overridden.has(canonicalId)) {
      validateStageModel(canonicalId, execConfig, switches, rejections);
      validateStageEscalation(canonicalId, execConfig, rejections);
    }
  }
  return { policyStages, executionStages };
}
