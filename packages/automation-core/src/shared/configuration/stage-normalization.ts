import { DEFAULT_STAGE_ROUTING } from "./defaults.ts";
import type {
  Rejection,
  StageExecutionConfig,
  StagePolicyEntry,
} from "./types.ts";
import { readOptionalBoolean } from "./validators.ts";

const STAGE_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  specVerify: "spec-verify",
  mutationTesting: "mutation-testing",
  scanArchitecture: "architecture-scanning",
  mergeRisk: "merge-risk",
  mergeRiskClassifier: "merge-risk-classifier",
});

/** Normalize camelCase legacy/schema stage aliases to canonical kebab-case stage keys. */
export function normalizeStageKey(stageId: string): string {
  return Object.hasOwn(STAGE_KEY_ALIASES, stageId)
    ? (STAGE_KEY_ALIASES[stageId] ?? stageId)
    : stageId;
}

/** Seed a canonicalized stage execution map, eliminating unnormalized alias keys. */
export function buildCanonicalExecutionStages(
  baseExecutionStages: Readonly<Record<string, StageExecutionConfig>>,
): Record<string, StageExecutionConfig> {
  const executionStages: Record<string, StageExecutionConfig> = {};
  for (const [stageId, execConfig] of Object.entries(DEFAULT_STAGE_ROUTING)) {
    const canonicalId = normalizeStageKey(stageId);
    if (canonicalId === stageId || executionStages[canonicalId] === undefined) {
      executionStages[canonicalId] = execConfig;
    }
  }
  for (const [stageId, execConfig] of Object.entries(baseExecutionStages)) {
    const canonicalId = normalizeStageKey(stageId);
    executionStages[canonicalId] = {
      ...(executionStages[canonicalId] ?? {}),
      ...execConfig,
    };
  }
  return executionStages;
}

/** Merge a stage mode, where an explicit `enabled: true` clears an inherited `mode: "off"`. */
export function mergeStageMode(
  enabled: boolean | undefined,
  mode: StagePolicyEntry["mode"],
  inherited: StagePolicyEntry["mode"],
): StagePolicyEntry["mode"] {
  const clearsInheritedOff =
    enabled === true && mode === undefined && inherited === "off";
  return clearsInheritedOff ? undefined : (mode ?? inherited);
}

/**
 * Derive effective `enabled` and `mode` so setting `mode: "off"` disables a
 * stage even when `enabled` is inherited from defaults, and later `enabled: true`
 * overrides clear a inherited `mode: "off"`.
 */
export function resolveStageEnabledAndMode(params: {
  readonly rawStage: Readonly<Record<string, unknown>>;
  readonly base: StageExecutionConfig;
  readonly path: string;
  readonly parseMode: (
    raw: unknown,
    path: string,
    rejections: Rejection[],
  ) => StagePolicyEntry["mode"];
  readonly rejections: Rejection[];
}): {
  readonly enabled: boolean | undefined;
  readonly mode: StageExecutionConfig["mode"];
} {
  const explicitEnabled = readOptionalBoolean(
    params.rawStage,
    "enabled",
    params.path,
    params.rejections,
  );
  const explicitMode = params.parseMode(
    params.rawStage.mode,
    `${params.path}.mode`,
    params.rejections,
  );
  let enabled = params.base.enabled;
  if (explicitEnabled !== undefined) {
    enabled = explicitEnabled;
  } else if (explicitMode === "off") {
    enabled = false;
  } else if (explicitMode !== undefined && params.base.mode === "off") {
    enabled = true;
  }
  const mode = mergeStageMode(explicitEnabled, explicitMode, params.base.mode);
  return { enabled, mode };
}
