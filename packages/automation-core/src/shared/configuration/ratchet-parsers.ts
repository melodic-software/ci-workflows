import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type {
  ConfigWarning,
  RatchetMode,
  Rejection,
  ResolvedAutomationConfig,
} from "./types.ts";
import {
  isPlainObject,
  readOptionalPositiveInt,
  readOptionalStringArray,
} from "./validators.ts";

const RATCHET_MODES = new Set<RatchetMode>(["off", "warn", "error"]);

function parseRatchetMode(
  raw: Readonly<Record<string, unknown>>,
  key: string,
  fallback: RatchetMode,
  rejections: Rejection[],
): RatchetMode {
  if (!(key in raw) || raw[key] === undefined) {
    return fallback;
  }
  const value = raw[key];
  if (typeof value === "boolean") {
    return value ? "error" : "off";
  }
  if (typeof value === "string" && RATCHET_MODES.has(value as RatchetMode)) {
    return value as RatchetMode;
  }
  rejections.push({
    path: `checks.ratchets.${key}`,
    message: 'Expected "off", "warn", "error", or boolean',
    code: "invalid-ratchet-mode",
  });
  return fallback;
}

function parseContextBudgetsKb(
  raw: unknown,
  rejections: Rejection[],
): Readonly<Record<string, number>> {
  const defaults = DEFAULT_AUTOMATION_CONFIG.checks.ratchets.contextBudgetsKb;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.ratchets.contextBudgetsKb",
      message: "Expected object mapping budget names to integer kilobytes",
      code: "invalid-object",
    });
    return defaults;
  }
  const merged: Record<string, number> = { ...defaults };
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      rejections.push({
        path: `checks.ratchets.contextBudgetsKb.${key}`,
        message: "Expected positive integer kilobyte budget",
        code: "invalid-integer",
      });
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Parse `checks.ratchets` into canonical `ResolvedAutomationConfig["checks"]["ratchets"]`,
 * cleanly tolerating legacy `mutationMinKillRatePct` and `.factory.json` aliases in Wave 1-2.
 */
export function parseRatchetConfig(
  raw: unknown,
  rejections: Rejection[],
  warnings: ConfigWarning[],
  legacyMode = false,
): ResolvedAutomationConfig["checks"]["ratchets"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.checks.ratchets;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.ratchets",
      message: "Expected checks.ratchets to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  if ("mutationMinKillRatePct" in raw) {
    if (legacyMode) {
      warnings.push({
        path: "checks.ratchets.mutationMinKillRatePct",
        message:
          "Deprecated numeric mutation kill-rate gate ignored; diff-scoped survivor reporting replaces fixed percentage gates",
        code: "deprecated-mutation-gate",
      });
    } else {
      rejections.push({
        path: "checks.ratchets.mutationMinKillRatePct",
        message:
          "mutationMinKillRatePct was retired in automation.schema.json; remove it",
        code: "retired-ratchet-key",
      });
    }
  }
  const maxInlineRunLines =
    readOptionalPositiveInt(
      raw,
      "maxInlineRunLines",
      "checks.ratchets",
      rejections,
      1,
    ) ??
    readOptionalPositiveInt(
      raw,
      "inlineRunLines",
      "checks.ratchets",
      rejections,
      1,
    ) ??
    defaults.maxInlineRunLines;
  const maxInlineScriptLines =
    readOptionalPositiveInt(
      raw,
      "maxInlineScriptLines",
      "checks.ratchets",
      rejections,
      1,
    ) ??
    readOptionalPositiveInt(
      raw,
      "inlineScriptLines",
      "checks.ratchets",
      rejections,
      1,
    ) ??
    defaults.maxInlineScriptLines;
  const maxParams =
    readOptionalPositiveInt(
      raw,
      "maxParams",
      "checks.ratchets",
      rejections,
      1,
    ) ??
    readOptionalPositiveInt(
      raw,
      "functionParams",
      "checks.ratchets",
      rejections,
      1,
    ) ??
    defaults.maxParams;

  const bidiUnicode = parseRatchetMode(
    raw,
    "bidiUnicode",
    defaults.bidiUnicode,
    rejections,
  );
  const bidiUnicodeExclude =
    readOptionalStringArray(
      raw,
      "bidiUnicodeExclude",
      "checks.ratchets",
      rejections,
    ) ?? defaults.bidiUnicodeExclude;
  const noDeepParentTraversal = parseRatchetMode(
    raw,
    "noDeepParentTraversal",
    defaults.noDeepParentTraversal,
    rejections,
  );
  const cantFailTests = parseRatchetMode(
    raw,
    "cantFailTests",
    defaults.cantFailTests,
    rejections,
  );
  const contextBudgetsKb = parseContextBudgetsKb(
    raw.contextBudgetsKb,
    rejections,
  );

  return {
    maxInlineRunLines,
    maxInlineScriptLines,
    maxParams,
    bidiUnicode,
    bidiUnicodeExclude,
    noDeepParentTraversal,
    cantFailTests,
    contextBudgetsKb,
  };
}
