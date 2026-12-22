import { parseContextBudgets } from "./context-budget-parser.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type {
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
const ENFORCEMENT_MODES = new Set<"auto" | "enforcing" | "advisory">([
  "auto",
  "enforcing",
  "advisory",
]);
const WORKFLOW_PATH_RE = /^\.github\/workflows\/[^/\\]+\.ya?ml$/u;

function parseEnforcementMode(
  raw: Readonly<Record<string, unknown>>,
  rejections: Rejection[],
): "auto" | "enforcing" | "advisory" | undefined {
  if (!("mode" in raw) || raw.mode === undefined) {
    return undefined;
  }
  const value = raw.mode;
  if (
    typeof value === "string" &&
    ENFORCEMENT_MODES.has(value as "auto" | "enforcing" | "advisory")
  ) {
    return value as "auto" | "enforcing" | "advisory";
  }
  rejections.push({
    path: "checks.ratchets.mode",
    message: 'Expected "auto", "enforcing", or "advisory"',
    code: "invalid-enum",
  });
  return undefined;
}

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

function parseMaxWorkflowInputsByFile(
  raw: unknown,
  rejections: Rejection[],
): Readonly<Record<string, number>> {
  if (raw === undefined) {
    return {};
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.ratchets.maxWorkflowInputsByFile",
      message: "Expected object mapping workflow paths to integer input limits",
      code: "invalid-object",
    });
    return {};
  }
  const limits: Record<string, number> = {};
  for (const [file, value] of Object.entries(raw)) {
    if (!WORKFLOW_PATH_RE.test(file)) {
      rejections.push({
        path: `checks.ratchets.maxWorkflowInputsByFile.${file}`,
        message:
          "Expected a repo-relative workflow path such as .github/workflows/name.yml",
        code: "invalid-path",
      });
      continue;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      rejections.push({
        path: `checks.ratchets.maxWorkflowInputsByFile.${file}`,
        message: "Expected positive integer input limit",
        code: "invalid-integer",
      });
      continue;
    }
    limits[file] = value;
  }
  return limits;
}

/**
 * Parse `checks.ratchets` into canonical `ResolvedAutomationConfig["checks"]["ratchets"]`.
 */
export function parseRatchetConfig(
  raw: unknown,
  rejections: Rejection[],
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
  const mode = parseEnforcementMode(raw, rejections);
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
  const banEnvScripts = parseRatchetMode(
    raw,
    "banEnvScripts",
    defaults.banEnvScripts ?? "error",
    rejections,
  );
  const maxIfOperators =
    readOptionalPositiveInt(
      raw,
      "maxIfOperators",
      "checks.ratchets",
      rejections,
      0,
    ) ??
    defaults.maxIfOperators ??
    0;
  const banIfFormatPacking = parseRatchetMode(
    raw,
    "banIfFormatPacking",
    defaults.banIfFormatPacking ?? "error",
    rejections,
  );
  const maxWorkflowInputs =
    readOptionalPositiveInt(
      raw,
      "maxWorkflowInputs",
      "checks.ratchets",
      rejections,
      0,
    ) ??
    defaults.maxWorkflowInputs ??
    0;
  const maxWorkflowInputsByFile = parseMaxWorkflowInputsByFile(
    raw.maxWorkflowInputsByFile,
    rejections,
  );
  const maxActionInputs =
    readOptionalPositiveInt(
      raw,
      "maxActionInputs",
      "checks.ratchets",
      rejections,
      0,
    ) ??
    defaults.maxActionInputs ??
    0;
  const zeroWorkflowComments = parseRatchetMode(
    raw,
    "zeroWorkflowComments",
    defaults.zeroWorkflowComments ?? "off",
    rejections,
  );
  const maxWorkflowLines =
    readOptionalPositiveInt(
      raw,
      "maxWorkflowLines",
      "checks.ratchets",
      rejections,
      0,
    ) ??
    defaults.maxWorkflowLines ??
    0;
  const requireJobTimeout = parseRatchetMode(
    raw,
    "requireJobTimeout",
    defaults.requireJobTimeout ?? "off",
    rejections,
  );
  const requireShaPins = parseRatchetMode(
    raw,
    "requireShaPins",
    defaults.requireShaPins ?? "off",
    rejections,
  );
  let requireShaPinsStrict = defaults.requireShaPinsStrict ?? false;
  if ("requireShaPinsStrict" in raw && raw.requireShaPinsStrict !== undefined) {
    if (typeof raw.requireShaPinsStrict === "boolean") {
      requireShaPinsStrict = raw.requireShaPinsStrict;
    } else {
      rejections.push({
        path: "checks.ratchets.requireShaPinsStrict",
        message: "Expected boolean",
        code: "invalid-boolean",
      });
    }
  }
  const banLegacyGithubJs = parseRatchetMode(
    raw,
    "banLegacyGithubJs",
    defaults.banLegacyGithubJs ?? "off",
    rejections,
  );
  const contextBudgetsKb = parseContextBudgetsKb(
    raw.contextBudgetsKb,
    rejections,
  );
  const contextBudgets = parseContextBudgets(raw.contextBudgets, rejections);

  return {
    ...(mode === undefined ? {} : { mode }),
    maxInlineRunLines,
    maxInlineScriptLines,
    maxParams,
    bidiUnicode,
    bidiUnicodeExclude,
    noDeepParentTraversal,
    cantFailTests,
    banEnvScripts,
    maxIfOperators,
    banIfFormatPacking,
    maxWorkflowInputs,
    maxWorkflowInputsByFile,
    maxActionInputs,
    zeroWorkflowComments,
    maxWorkflowLines,
    requireJobTimeout,
    requireShaPins,
    requireShaPinsStrict,
    banLegacyGithubJs,
    contextBudgetsKb,
    contextBudgets,
  };
}
