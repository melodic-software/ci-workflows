/**
 * Execution and stage-policy section parsers for `automation.json`.
 * Zero Node builtins, zero I/O.
 */

import {
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_STAGE_ROUTING,
} from "./automation-config-defaults.ts";
import {
  isPlainObject,
  type Rejection,
  type ResolvedAutomationConfig,
  readOptBool,
  readOptEnum,
  readOptInt,
  readOptStr,
  readOptStrArr,
  type StageExecutionConfig,
  type StageMode,
  type StagePolicyEntry,
  type StageProfileConfig,
} from "./automation-config-types.ts";
import {
  CAPABILITY_TIERS,
  type CapabilityTier,
  EFFORT_LEVELS,
  type EffortLevel,
  HARNESS_IDS,
  type HarnessId,
  WORK_TYPES,
  type WorkType,
} from "./domain-values.ts";

const STAGE_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  specVerify: "spec-verify",
  mutationTesting: "mutation-testing",
  scanArchitecture: "architecture-scanning",
});

const STAGE_MODES: readonly StageMode[] = [
  "off",
  "advisory",
  "enforcing",
  "deterministic",
  "tiered",
  "llm",
];

export function normalizeStageKey(stageId: string): string {
  return Object.hasOwn(STAGE_KEY_ALIASES, stageId)
    ? (STAGE_KEY_ALIASES[stageId] ?? stageId)
    : stageId;
}

export function parseSingleStage(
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
  const explicitEnabled = readOptBool(rawStage, "enabled", path, rejections);
  const explicitMode = readOptEnum(
    readOptStr(rawStage, "mode", path, rejections),
    STAGE_MODES,
    `${path}.mode`,
    rejections,
  );
  let enabled = explicitEnabled ?? base.enabled;
  if (explicitEnabled === undefined && explicitMode === "off") enabled = false;
  else if (
    explicitEnabled === undefined &&
    explicitMode !== undefined &&
    base.mode === "off"
  )
    enabled = true;
  const clearedOff =
    Boolean(explicitEnabled) &&
    explicitMode === undefined &&
    base.mode === "off";
  const mode = clearedOff ? undefined : (explicitMode ?? base.mode);

  const harness =
    readOptEnum(
      readOptStr(rawStage, "harness", path, rejections),
      HARNESS_IDS,
      `${path}.harness`,
      rejections,
    ) ?? base.harness;
  const effort =
    readOptEnum(
      readOptStr(rawStage, "effort", path, rejections),
      EFFORT_LEVELS,
      `${path}.effort`,
      rejections,
    ) ?? base.effort;

  let profile: StageProfileConfig | undefined = base.profile;
  if (rawStage.profile !== undefined) {
    if (!isPlainObject(rawStage.profile)) {
      rejections.push({
        path: `${path}.profile`,
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      const capTier =
        readOptEnum(
          readOptStr(
            rawStage.profile,
            "capabilityTier",
            `${path}.profile`,
            rejections,
          ),
          CAPABILITY_TIERS,
          `${path}.profile.capabilityTier`,
          rejections,
        ) ?? base.profile?.capabilityTier;
      const workType =
        readOptEnum(
          readOptStr(
            rawStage.profile,
            "workType",
            `${path}.profile`,
            rejections,
          ),
          WORK_TYPES,
          `${path}.profile.workType`,
          rejections,
        ) ?? base.profile?.workType;
      const workload =
        readOptStr(
          rawStage.profile,
          "workload",
          `${path}.profile`,
          rejections,
        ) ?? base.profile?.workload;
      profile = {
        ...(capTier === undefined
          ? {}
          : { capabilityTier: capTier as CapabilityTier }),
        ...(workType === undefined ? {} : { workType: workType as WorkType }),
        ...(workload === undefined ? {} : { workload }),
      };
    }
  }

  const provider =
    readOptStr(rawStage, "provider", path, rejections) ?? base.provider;
  const command =
    readOptStrArr(rawStage, "command", path, rejections) ?? base.command;
  const model = readOptStr(rawStage, "model", path, rejections) ?? base.model;
  const maxTurns =
    readOptInt(rawStage, "maxTurns", path, rejections, 1) ?? base.maxTurns;
  const prompt =
    readOptStr(rawStage, "prompt", path, rejections) ?? base.prompt;
  const skipPaths =
    readOptStrArr(rawStage, "skipPaths", path, rejections) ?? base.skipPaths;
  const escalateOn =
    readOptStrArr(rawStage, "escalateOn", path, rejections) ?? base.escalateOn;
  const prePushSimplify =
    readOptBool(rawStage, "prePushSimplify", path, rejections) ??
    base.prePushSimplify;

  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(harness === undefined ? {} : { harness: harness as HarnessId }),
    ...(provider === undefined ? {} : { provider }),
    ...(profile === undefined ? {} : { profile }),
    ...(command === undefined ? {} : { command }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort: effort as EffortLevel }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(mode === undefined ? {} : { mode }),
    ...(escalateOn === undefined ? {} : { escalateOn }),
    ...(skipPaths === undefined ? {} : { skipPaths }),
    ...(prePushSimplify === undefined ? {} : { prePushSimplify }),
  };
}

export function parseExecutionAndStages(
  rawExec: unknown,
  rawStages: unknown,
  rejections: Rejection[],
): {
  readonly execution: ResolvedAutomationConfig["execution"];
  readonly stages: Readonly<Record<string, StagePolicyEntry>>;
} {
  const dExec = DEFAULT_AUTOMATION_CONFIG.execution;
  const executionStages: Record<string, StageExecutionConfig> = {
    ...DEFAULT_STAGE_ROUTING,
  };
  let catalogRef = dExec.catalogRef;
  let blockedCapabilityTiers = dExec.blockedCapabilityTiers;
  let defaultHarness = dExec.defaultHarness;
  let harnesses = dExec.harnesses;
  const promptOverrides: Record<string, string> = {};

  if (rawExec !== undefined) {
    if (!isPlainObject(rawExec)) {
      rejections.push({
        path: "execution",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      catalogRef =
        readOptStr(rawExec, "catalogRef", "execution", rejections) ??
        dExec.catalogRef;
      defaultHarness =
        readOptEnum(
          readOptStr(rawExec, "defaultHarness", "execution", rejections),
          HARNESS_IDS,
          "execution.defaultHarness",
          rejections,
        ) ?? dExec.defaultHarness;
      const hRaw = readOptStrArr(rawExec, "harnesses", "execution", rejections);
      if (hRaw !== undefined) {
        harnesses = hRaw
          .map((h) =>
            readOptEnum(h, HARNESS_IDS, "execution.harnesses", rejections),
          )
          .filter((h): h is HarnessId => h !== undefined);
      }
      const tiersObj = isPlainObject(rawExec.policy) ? rawExec.policy : rawExec;
      const tierPath = isPlainObject(rawExec.policy)
        ? "execution.policy"
        : "execution";
      const tiersRaw = readOptStrArr(
        tiersObj,
        "blockedCapabilityTiers",
        tierPath,
        rejections,
      );
      if (tiersRaw !== undefined) {
        blockedCapabilityTiers = tiersRaw
          .map((t) =>
            readOptEnum(
              t,
              CAPABILITY_TIERS,
              `${tierPath}.blockedCapabilityTiers`,
              rejections,
            ),
          )
          .filter((t): t is CapabilityTier => t !== undefined);
      }
      for (const mapVal of [rawExec.stageOverrides, rawExec.stages]) {
        if (mapVal === undefined) continue;
        if (!isPlainObject(mapVal)) {
          rejections.push({
            path: "execution.stages",
            message: "Expected object",
            code: "invalid-object",
          });
          continue;
        }
        for (const [id, val] of Object.entries(mapVal)) {
          const cid = normalizeStageKey(id);
          executionStages[cid] = parseSingleStage(
            id,
            val,
            executionStages[cid] ?? {},
            rejections,
          );
        }
      }
      if (isPlainObject(rawExec.promptOverrides)) {
        for (const [k, v] of Object.entries(rawExec.promptOverrides)) {
          if (typeof v === "string") promptOverrides[k] = v;
        }
      }
    }
  }

  const policyStages: Record<string, StagePolicyEntry> = {
    ...DEFAULT_AUTOMATION_CONFIG.stages,
  };
  for (const [id, execCfg] of Object.entries(executionStages)) {
    const cid = normalizeStageKey(id);
    const prev = policyStages[cid] ?? { enabled: true };
    const nextMode = execCfg.mode ?? prev.mode;
    policyStages[cid] = {
      enabled: execCfg.enabled ?? prev.enabled,
      ...(nextMode !== undefined ? { mode: nextMode } : {}),
    };
  }
  if (rawStages !== undefined) {
    if (!isPlainObject(rawStages)) {
      rejections.push({
        path: "stages",
        message: "Expected object",
        code: "invalid-object",
      });
    } else {
      for (const [id, val] of Object.entries(rawStages)) {
        const cid = normalizeStageKey(id);
        const parsed = parseSingleStage(
          id,
          val,
          executionStages[cid] ?? {},
          rejections,
        );
        executionStages[cid] = parsed;
        const prev = policyStages[cid] ?? { enabled: true };
        const nextMode = parsed.mode ?? prev.mode;
        policyStages[cid] = {
          enabled: parsed.enabled ?? prev.enabled,
          ...(nextMode !== undefined ? { mode: nextMode } : {}),
        };
      }
    }
  }

  return {
    execution: {
      catalogRef,
      blockedCapabilityTiers,
      defaultHarness,
      harnesses,
      stages: executionStages,
      promptOverrides,
    },
    stages: policyStages,
  };
}
