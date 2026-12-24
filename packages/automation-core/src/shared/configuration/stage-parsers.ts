import { WORK_TYPES } from "#shared/kernel/index.ts";

import { CAPABILITY_TIERS, EFFORT_ESCALATION, HARNESS_SET, higherEffort } from "./catalog.ts";
import { DEFAULT_AUTOMATION_CONFIG, DEFAULT_STAGE_ROUTING } from "./defaults.ts";
import {
  parseArchitectureStageConfig,
  parseMutationTestingConfig,
  parseStageIncrementalConfig,
  pickStageExtensionPolicyFields,
} from "./extension-stage-parsers.ts";
import { parseSemanticClassifierConfig } from "./policy-cascade-parsers.ts";
import { validateStageEscalation } from "./routing-policy.ts";
import { rejectUnknownStageKeys } from "./stage-keys.ts";
import {
  acceptedStageEntries,
  buildCanonicalExecutionStages,
  mergeStageMode,
  normalizeStageKey,
  resolveStageEnabledAndMode,
} from "./stage-normalization.ts";
import type {
  Rejection,
  StageExecutionConfig,
  StagePolicyEntry,
  StageProfileConfig,
} from "./types.ts";
import {
  COMMAND_RULES,
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  KEBAB_CASE,
  readObject,
  readOptionalBoolean,
  readOptionalEnumValue,
  readOptionalInteger,
  readOptionalString,
  readOptionalStringArray,
  readShapedText,
  rejectUnknownKeys,
} from "./validators.ts";

type StageMode = NonNullable<StagePolicyEntry["mode"]>;

const SPEC_VERIFY_MODES: readonly StageMode[] = ["off", "advisory", "enforcing"];

const STAGE_MODES: readonly StageMode[] = [...SPEC_VERIFY_MODES, "deterministic", "tiered", "llm"];

const WORK_TYPE_SPEC = {
  allowed: WORK_TYPES,
  label: "work type",
  notAFix: DEFAULT_THEN_APPLIES,
};

const PROFILE_KEYS: ReadonlySet<string> = new Set([
  "workType",
  "capabilityTier",
  "workload",
] satisfies (keyof StageProfileConfig)[]);

const CAPABILITY_TIER_SPEC = {
  allowed: CAPABILITY_TIERS,
  label: "capability tier",
  notAFix: DEFAULT_THEN_APPLIES,
};

export const HARNESS_SPEC = {
  allowed: [...HARNESS_SET],
  label: "harness",
  notAFix: DEFAULT_THEN_APPLIES,
};

const EFFORT_SPEC = {
  allowed: EFFORT_ESCALATION,
  label: "effort",
  notAFix: DEFAULT_THEN_APPLIES,
};

function parseStageProfile(
  raw: unknown,
  base: StageProfileConfig | undefined,
  path: string,
  rejections: Rejection[],
): StageProfileConfig | undefined {
  if (raw === undefined) {
    return base;
  }
  const obj = readObject(raw, path, "profile", rejections);
  if (obj === undefined) {
    return base;
  }
  rejectUnknownKeys(obj, PROFILE_KEYS, path, rejections, "profile property");
  const capabilityTier = readOptionalEnumValue(
    obj.capabilityTier,
    `${path}.capabilityTier`,
    CAPABILITY_TIER_SPEC,
    rejections,
  );
  const workType = readOptionalEnumValue(
    obj.workType,
    `${path}.workType`,
    WORK_TYPE_SPEC,
    rejections,
  );
  const workload = readShapedText(obj.workload, `${path}.workload`, KEBAB_CASE, rejections);
  return {
    ...base,
    ...(workType === undefined ? {} : { workType }),
    ...(capabilityTier === undefined ? {} : { capabilityTier }),
    ...(workload === undefined ? {} : { workload }),
  };
}

export function parseSingleExecutionStage(
  mapPath: string,
  stageId: string,
  rawStage: unknown,
  base: StageExecutionConfig,
  rejections: Rejection[],
): StageExecutionConfig {
  const path = `${mapPath}.${stageId}`;
  if (!isPlainObject(rawStage)) {
    rejections.push({
      path,
      message: "Expected stage object",
      code: "invalid-object",
    });
    return base;
  }
  rejectUnknownStageKeys(rawStage, mapPath, stageId, rejections);
  const { enabled, mode } = resolveStageEnabledAndMode({
    rawStage,
    base,
    path,
    allowedModes: normalizeStageKey(stageId) === "spec-verify" ? SPEC_VERIFY_MODES : STAGE_MODES,
    rejections,
  });
  const profile = parseStageProfile(rawStage.profile, base.profile, `${path}.profile`, rejections);
  const effort =
    readOptionalEnumValue(rawStage.effort, `${path}.effort`, EFFORT_SPEC, rejections) ??
    base.effort;
  const escalationEffort = higherEffort(
    readOptionalEnumValue(
      rawStage.escalationEffort,
      `${path}.escalationEffort`,
      EFFORT_SPEC,
      rejections,
    ) ?? base.escalationEffort,
    effort,
  );
  const provider =
    readShapedText(rawStage.provider, `${path}.provider`, KEBAB_CASE, rejections) ?? base.provider;
  const command =
    readOptionalStringArray(rawStage, "command", path, rejections, COMMAND_RULES) ?? base.command;
  const prompt = readOptionalString(rawStage, "prompt", path, rejections) ?? base.prompt;
  const model = readOptionalString(rawStage, "model", path, rejections) ?? base.model;
  const maxTurns =
    readOptionalInteger(rawStage, "maxTurns", path, rejections, { min: 1, max: 200 }) ??
    base.maxTurns;
  const harness =
    readOptionalEnumValue(rawStage.harness, `${path}.harness`, HARNESS_SPEC, rejections) ??
    base.harness;
  const skipPaths =
    readOptionalStringArray(rawStage, "skipPaths", path, rejections) ?? base.skipPaths;
  const escalateOn =
    readOptionalStringArray(rawStage, "escalateOn", path, rejections, { minItems: 1 }) ??
    base.escalateOn;
  const prePushSimplify =
    readOptionalBoolean(rawStage, "prePushSimplify", path, rejections) ?? base.prePushSimplify;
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
  const mutationExt = parseMutationTestingConfig(rawStage, path, rejections, base);
  const archExt = parseArchitectureStageConfig(rawStage, path, rejections, base);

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
  const nextMode = mergeStageMode(execConfig.enabled, execConfig.mode, prevPolicy.mode);
  return {
    enabled: execConfig.enabled ?? prevPolicy.enabled,
    ...(nextMode === undefined ? {} : { mode: nextMode }),
    ...pickStageExtensionPolicyFields(execConfig, prevPolicy),
  };
}

export function parseStageConfigurations(
  rawStages: unknown,
  rejections: Rejection[],
  baseExecutionStages: Readonly<Record<string, StageExecutionConfig>> = DEFAULT_STAGE_ROUTING,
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
    policyStages[canonicalId] = mergePolicyFromExecution(prevPolicy, execConfig);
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
  for (const [stageId, rawStage] of acceptedStageEntries(overrides, "stages", rejections)) {
    const canonicalId = normalizeStageKey(stageId);
    overridden.add(canonicalId);
    const baseExec = executionStages[canonicalId] ?? {};
    const parsedExec = parseSingleExecutionStage("stages", stageId, rawStage, baseExec, rejections);
    validateStageEscalation(canonicalId, parsedExec, rejections);
    executionStages[canonicalId] = parsedExec;

    const prevPolicy = policyStages[canonicalId] ?? { enabled: true };
    policyStages[canonicalId] = mergePolicyFromExecution(prevPolicy, parsedExec);
  }
  for (const [stageId, execConfig] of Object.entries(baseExecutionStages)) {
    const canonicalId = normalizeStageKey(stageId);
    if (!overridden.has(canonicalId)) {
      validateStageEscalation(canonicalId, execConfig, rejections);
    }
  }
  return { policyStages, executionStages };
}
