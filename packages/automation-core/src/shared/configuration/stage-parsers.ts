import { WORK_TYPES } from "#shared/kernel/index.ts";

import { EFFORT_ESCALATION, HARNESS_SET, higherEffort, MODEL_LEVELS } from "./catalog.ts";
import { DEFAULT_AUTOMATION_CONFIG, DEFAULT_STAGE_ROUTING } from "./defaults.ts";
import {
  parseArchitectureStageConfig,
  parseMutationTestingConfig,
  parseStageIncrementalConfig,
  pickStageExtensionPolicyFields,
} from "./extension-stage-parsers.ts";
import { COMMAND_RULES, readOptionalStringArray } from "./list-readers.ts";
import { parseSemanticClassifierConfig } from "./policy-cascade-parsers.ts";
import {
  EFFORT_ESCALATE_ON_STAGES,
  ESCALATE_ON_STAGES,
  rejectUnknownStageKeys,
} from "./stage-fields.ts";
import {
  acceptedStageEntries,
  buildCanonicalExecutionStages,
  mergeStageMode,
  normalizeStageKey,
  resolveStageEnabledAndMode,
} from "./stage-normalization.ts";
import type {
  ConfigWarning,
  Rejection,
  StageExecutionConfig,
  StagePolicyEntry,
  StageProfileConfig,
} from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  KEBAB_CASE,
  readObject,
  readOptionalBoolean,
  readOptionalEnumValue,
  readOptionalInteger,
  readOptionalString,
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

const MODEL_LEVEL_SPEC = {
  allowed: MODEL_LEVELS,
  label: "model level",
  notAFix: DEFAULT_THEN_APPLIES,
};

export const HARNESS_SPEC = {
  allowed: [...HARNESS_SET],
  label: "harness",
  notAFix: DEFAULT_THEN_APPLIES,
};

const ACTIVE_AUTHOR_COOLDOWN_RANGE = { min: 0, max: 1440 };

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
    MODEL_LEVEL_SPEC,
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

function readStageEscalateOn(params: {
  readonly rawStage: Readonly<Record<string, unknown>>;
  readonly stageId: string;
  readonly path: string;
  readonly base: readonly string[] | undefined;
  readonly rejections: Rejection[];
  readonly warnings: ConfigWarning[];
}): readonly string[] | undefined {
  const { rawStage, stageId, path, base, rejections, warnings } = params;
  const parsed = readOptionalStringArray(rawStage, "escalateOn", path, rejections, {
    minItems: 1,
  });
  if (parsed === undefined) {
    return base;
  }
  const canonical = normalizeStageKey(stageId);
  if (!ESCALATE_ON_STAGES.has(canonical)) {
    warnings.push({
      path: `${path}.escalateOn`,
      code: "deprecated-escalate-on",
      message: `"escalateOn" on stage "${stageId}" is deprecated and ignored (only merge-risk, work-implementation, and pull-request-unblocking consume escalateOn).`,
    });
  } else if (EFFORT_ESCALATE_ON_STAGES.has(canonical)) {
    const unsupported = parsed.filter((item) => item !== "deterministic-failure");
    if (unsupported.length > 0) {
      warnings.push({
        path: `${path}.escalateOn`,
        code: "unsupported-escalate-on-trigger",
        message: `Unsupported escalateOn trigger(s) on stage "${stageId}": ${unsupported.join(", ")} (only "deterministic-failure" is consumed).`,
      });
    }
  }
  return parsed;
}

export interface ParseSingleExecutionStageInput {
  readonly mapPath: string;
  readonly stageId: string;
  readonly rawStage: unknown;
  readonly base: StageExecutionConfig;
  readonly rejections: Rejection[];
  readonly warnings?: ConfigWarning[];
}

export function parseSingleExecutionStage(
  input: ParseSingleExecutionStageInput,
): StageExecutionConfig {
  const { mapPath, stageId, rawStage, base, rejections } = input;
  const warnings = input.warnings ?? [];
  const path = `${mapPath}.${stageId}`;
  if (!acceptsObject(rawStage, path, "stage", rejections)) return base;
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
    readOptionalInteger(rawStage, "maxTurns", path, rejections, {
      min: 1,
      max: 200,
    }) ?? base.maxTurns;
  const timeoutMinutes =
    readOptionalInteger(rawStage, "timeoutMinutes", path, rejections, {
      min: 1,
      max: 75,
    }) ?? base.timeoutMinutes;
  const harness =
    readOptionalEnumValue(rawStage.harness, `${path}.harness`, HARNESS_SPEC, rejections) ??
    base.harness;
  const skipPaths =
    readOptionalStringArray(rawStage, "skipPaths", path, rejections) ?? base.skipPaths;
  const escalateOn = readStageEscalateOn({
    rawStage,
    stageId,
    path,
    base: base.escalateOn,
    rejections,
    warnings,
  });
  const prePushSimplify =
    readOptionalBoolean(rawStage, "prePushSimplify", path, rejections) ?? base.prePushSimplify;
  const activeAuthorCooldownMinutes =
    readOptionalInteger(
      rawStage,
      "activeAuthorCooldownMinutes",
      path,
      rejections,
      ACTIVE_AUTHOR_COOLDOWN_RANGE,
    ) ?? base.activeAuthorCooldownMinutes;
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
    ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(base.schema === undefined ? {} : { schema: base.schema }),
    ...(mode === undefined ? {} : { mode }),
    ...(escalateOn === undefined ? {} : { escalateOn }),
    ...(skipPaths === undefined ? {} : { skipPaths }),
    ...(incremental === undefined ? {} : { incremental }),
    ...(semanticClassifier === undefined ? {} : { semanticClassifier }),
    ...(activeAuthorCooldownMinutes === undefined ? {} : { activeAuthorCooldownMinutes }),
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
  warnings: ConfigWarning[] = [],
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
  if (!acceptsObject(overrides, "stages", "stages", rejections))
    return { policyStages, executionStages };
  for (const [stageId, rawStage] of acceptedStageEntries(overrides, "stages", rejections)) {
    const canonicalId = normalizeStageKey(stageId);
    const baseExec = executionStages[canonicalId] ?? {};
    const parsedExec = parseSingleExecutionStage({
      mapPath: "stages",
      stageId,
      rawStage,
      base: baseExec,
      rejections,
      warnings,
    });
    executionStages[canonicalId] = parsedExec;

    const prevPolicy = policyStages[canonicalId] ?? { enabled: true };
    policyStages[canonicalId] = mergePolicyFromExecution(prevPolicy, parsedExec);
  }
  return { policyStages, executionStages };
}
