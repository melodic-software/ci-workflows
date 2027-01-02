import { movedSettingMessage } from "./review-policy.ts";
import type { Rejection, SemanticClassifierConfig, SemanticClassifierMode } from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  readOptionalBoolean,
  readOptionalEnumValue,
  rejectKeysOutside,
  unknownKeyMessage,
} from "./validators.ts";

const SEMANTIC_CLASSIFIER_KNOWN_KEYS = new Set(["enabled", "mode", "allowScopeDeltaCarryForward"]);

const SEMANTIC_CLASSIFIER_MODES: readonly SemanticClassifierMode[] = [
  "off",
  "advisory",
  "enforcing",
];

export const DEFAULT_SEMANTIC_CLASSIFIER_CONFIG: SemanticClassifierConfig = Object.freeze({
  enabled: true,
  mode: "enforcing",
  allowScopeDeltaCarryForward: true,
});

/** A missing or unknown mode takes the default, so a mistake cannot switch the hold off. */
export function resolveSemanticClassifierMode(value: unknown): SemanticClassifierMode {
  return (
    SEMANTIC_CLASSIFIER_MODES.find((mode) => mode === value) ??
    DEFAULT_SEMANTIC_CLASSIFIER_CONFIG.mode
  );
}

export function parseSemanticClassifierConfig(
  raw: unknown,
  pathPrefix: string,
  rejections: Rejection[],
  base?: SemanticClassifierConfig,
): SemanticClassifierConfig | undefined {
  if (raw === undefined) return base;
  const scPath = `${pathPrefix}.semanticClassifier`;
  if (!acceptsObject(raw, scPath, "semanticClassifier", rejections)) return base;
  rejectKeysOutside(
    raw,
    SEMANTIC_CLASSIFIER_KNOWN_KEYS,
    scPath,
    rejections,
    (key) => movedSettingMessage(key) ?? unknownKeyMessage("configuration property", key),
  );
  const fallback = base ?? DEFAULT_SEMANTIC_CLASSIFIER_CONFIG;
  const mode =
    readOptionalEnumValue(
      raw.mode,
      `${scPath}.mode`,
      {
        allowed: SEMANTIC_CLASSIFIER_MODES,
        label: "semanticClassifier mode",
        notAFix: DEFAULT_THEN_APPLIES,
      },
      rejections,
    ) ?? fallback.mode;
  const explicitEnabled = readOptionalBoolean(raw, "enabled", scPath, rejections);
  const enabled =
    explicitEnabled === undefined ? (mode === "off" ? false : fallback.enabled) : explicitEnabled;
  return Object.freeze({
    enabled,
    mode: enabled ? mode : "off",
    allowScopeDeltaCarryForward:
      readOptionalBoolean(raw, "allowScopeDeltaCarryForward", scPath, rejections) ??
      fallback.allowScopeDeltaCarryForward,
  });
}

export function resolveSemanticClassifierConfig(config: {
  readonly stages: Readonly<
    Record<string, { readonly semanticClassifier?: SemanticClassifierConfig | undefined }>
  >;
  readonly execution: {
    readonly stages: Readonly<
      Record<string, { readonly semanticClassifier?: SemanticClassifierConfig | undefined }>
    >;
  };
}): SemanticClassifierConfig | undefined {
  return (
    config.execution.stages["merge-risk"]?.semanticClassifier ??
    config.stages["merge-risk"]?.semanticClassifier
  );
}
