import {
  EFFORT_ESCALATION,
  HARNESS_SET,
  normalizeCapabilityTier,
} from "./catalog.ts";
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
import { parseSemanticClassifierConfig } from "./policy-cascade-parsers.ts";
import {
  validateStageEscalation,
  validateStageModel,
} from "./routing-policy.ts";
import {
  acceptedStageEntries,
  buildCanonicalExecutionStages,
  mergeStageMode,
  normalizeStageKey,
  resolveStageEnabledAndMode,
} from "./stage-normalization.ts";
import type { EffectiveSwitches } from "./switches.ts";
import type {
  CapabilityTier,
  EffortLevel,
  Rejection,
  StageExecutionConfig,
  StagePolicyEntry,
  StageProfileConfig,
} from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalEnum,
  readOptionalPositiveInt,
  readOptionalString,
  readOptionalStringArray,
} from "./validators.ts";

const EFFORT_SET: ReadonlySet<EffortLevel> = new Set(EFFORT_ESCALATION);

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
  const effort =
    readOptionalEnum(
      rawStage,
      "effort",
      path,
      { allowed: EFFORT_SET, message: "Invalid effort" },
      rejections,
    ) ?? base.effort;
  const escalationEffort =
    readOptionalEnum(
      rawStage,
      "escalationEffort",
      path,
      { allowed: EFFORT_SET, message: "Invalid escalationEffort" },
      rejections,
    ) ?? base.escalationEffort;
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
  const harness =
    readOptionalEnum(
      rawStage,
      "harness",
      path,
      { allowed: HARNESS_SET, message: "Unknown harness" },
      rejections,
    ) ?? base.harness;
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
  const semanticClassifier = parseSemanticClassifierConfig(
    rawStage.semanticClassifier,
    path,
    rejections,
    base.semanticClassifier,
  );
  const mutationExt = parseMutationTestingConfig(
    rawStage,
    path,
    rejections,
    base,
  );
  const archExt = parseArchitectureStageConfig(
    rawStage,
    path,
    rejections,
    base,
  );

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
    ...(semanticClassifier === undefined ? {} : { semanticClassifier }),
    ...(prePushSimplify === undefined ? {} : { prePushSimplify }),
    ...mutationExt,
    ...archExt,
  };
}

function mergePolicyFromExecution(
  prevPolicy: StagePolicyEntry,
  execConfig: StageExecutionConfig,
): StagePolicyEntry {
  const nextMode = mergeStageMode(
    execConfig.enabled,
    execConfig.mode,
    prevPolicy.mode,
  );
  return {
    enabled: execConfig.enabled ?? prevPolicy.enabled,
    ...(nextMode === undefined ? {} : { mode: nextMode }),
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
  const overrides = rawStages === undefined ? {} : rawStages;
  if (!isPlainObject(overrides)) {
    rejections.push({
      path: "stages",
      message: "Expected stages map object",
      code: "invalid-object",
    });
    return { policyStages, executionStages };
  }
  const overridden = new Set<string>();
  for (const [stageId, rawStage] of acceptedStageEntries(
    overrides,
    "stages",
    rejections,
  )) {
    const canonicalId = normalizeStageKey(stageId);
    overridden.add(canonicalId);
    const baseExec = executionStages[canonicalId] ?? {};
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
