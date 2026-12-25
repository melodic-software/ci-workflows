import { ARCHITECTURE_KEYS, MUTATION_KEYS } from "./extension-stage-parsers.ts";
import { normalizeStageKey } from "./stage-normalization.ts";
import type { Rejection, StageExecutionConfig } from "./types.ts";
import { DEFAULT_THEN_APPLIES, unknownKeyMessage } from "./validators.ts";

type StageKey = keyof StageExecutionConfig;

const POLICY_KEYS: readonly StageKey[] = ["enabled", "mode", "escalateOn", "skipPaths"];

const REVIEW_KEYS: readonly StageKey[] = [
  "incremental",
  "semanticClassifier",
  "activeAuthorCooldownMinutes",
];

const RUN_KEYS: readonly StageKey[] = [
  ...POLICY_KEYS,
  "harness",
  "provider",
  "profile",
  "command",
  "model",
  "effort",
  "escalationEffort",
  "maxTurns",
  "prompt",
];

const EXECUTION_STAGE_KEYS: ReadonlySet<string> = new Set([
  ...RUN_KEYS,
  ...REVIEW_KEYS,
  "prePushSimplify",
]);

const DEFAULT_POLICY_STAGE_KEYS: ReadonlySet<string> = new Set([...POLICY_KEYS, ...REVIEW_KEYS]);

const POLICY_STAGE_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["spec-verify", new Set(POLICY_KEYS)],
  ["mutation-testing", new Set([...RUN_KEYS, ...MUTATION_KEYS])],
  ["architecture-scanning", new Set([...RUN_KEYS, ...ARCHITECTURE_KEYS])],
]);

const acceptedStageKeys = (mapPath: string, stageId: string): ReadonlySet<string> =>
  mapPath === "stages"
    ? (POLICY_STAGE_KEYS.get(normalizeStageKey(stageId)) ?? DEFAULT_POLICY_STAGE_KEYS)
    : EXECUTION_STAGE_KEYS;

export function rejectUnknownStageKeys(
  stage: Readonly<Record<string, unknown>>,
  mapPath: string,
  stageId: string,
  rejections: Rejection[],
): void {
  const accepted = acceptedStageKeys(mapPath, stageId);
  const otherMapPath = mapPath === "stages" ? "execution.stages" : "stages";
  const acceptedElsewhere = acceptedStageKeys(otherMapPath, stageId);
  for (const key of Object.keys(stage).filter((name) => !accepted.has(name))) {
    rejections.push({
      path: `${mapPath}.${stageId}.${key}`,
      message: acceptedElsewhere.has(key)
        ? `"${key}" is not a setting of ${mapPath}.${stageId}. Fix: move it to ${otherMapPath}.${stageId}. Not a fix: ${DEFAULT_THEN_APPLIES}`
        : unknownKeyMessage("stage property", key),
      code: "unknown-property",
    });
  }
}
