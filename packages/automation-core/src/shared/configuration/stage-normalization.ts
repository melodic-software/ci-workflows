import { STAGE_IDS } from "#shared/kernel/index.ts";
import { closestName } from "./closest-name.ts";
import { DEFAULT_STAGE_ROUTING } from "./defaults.ts";
import type {
  Rejection,
  StageExecutionConfig,
  StagePolicyEntry,
} from "./types.ts";
import { readOptionalBoolean, unknownKeyMessage } from "./validators.ts";

const STAGE_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  specVerify: "spec-verify",
  mutationTesting: "mutation-testing",
  scanArchitecture: "architecture-scanning",
  mergeRisk: "merge-risk",
  mergeRiskClassifier: "merge-risk-classifier",
});

export const ACCEPTED_STAGE_NAMES: ReadonlySet<string> = new Set([
  ...STAGE_IDS,
  ...Object.keys(DEFAULT_STAGE_ROUTING),
  ...Object.keys(STAGE_KEY_ALIASES),
]);

const CANONICAL_STAGE_NAMES: readonly string[] = [...ACCEPTED_STAGE_NAMES]
  .filter((name) => normalizeStageKey(name) === name)
  .sort();

function stageNameHint(name: string): string {
  const closest = closestName(name, CANONICAL_STAGE_NAMES);
  return closest === undefined
    ? `accepted names: ${CANONICAL_STAGE_NAMES.join(", ")}`
    : `closest accepted name: "${closest}"`;
}

export function acceptedStageEntries(
  stageMap: Readonly<Record<string, unknown>>,
  path: string,
  rejections: Rejection[],
): readonly (readonly [string, unknown])[] {
  return Object.entries(stageMap).filter(([name]) => {
    if (ACCEPTED_STAGE_NAMES.has(name)) return true;
    rejections.push({
      path: `${path}.${name}`,
      message: unknownKeyMessage("stage", name, stageNameHint(name)),
      code: "unknown-property",
    });
    return false;
  });
}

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
    Boolean(enabled) && mode === undefined && inherited === "off";
  return clearsInheritedOff ? undefined : (mode ?? inherited);
}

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

/**
 * Derive effective `enabled` and `mode` so setting `mode: "off"` disables a
 * stage even when `enabled` is inherited from defaults, and later `enabled: true`
 * overrides clear a inherited `mode: "off"`.
 */
export function resolveStageEnabledAndMode(params: {
  readonly rawStage: Readonly<Record<string, unknown>>;
  readonly base: StageExecutionConfig;
  readonly path: string;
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
  const explicitMode = parseStageMode(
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
