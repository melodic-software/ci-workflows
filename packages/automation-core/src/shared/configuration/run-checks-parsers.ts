import type {
  RunChecksConfig,
  StaticAnalysisMode,
  StringOrStringArray,
} from "#shared/kernel/index.ts";
import { parseCheckSwitch } from "./check-off-reason.ts";
import type { Rejection } from "./types.ts";
import {
  isPlainObject,
  STATIC_ANALYSIS_MODES,
  unknownKeyMessage,
} from "./validators.ts";

const CHECK_SWITCH_KEYS = new Set([
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "execBit",
  "machineSpecificPaths",
  "eolRenormalize",
  "commentHygiene",
  "commentLint",
  "lycheeOffline",
  "checkJsonschema",
  "maxFileLines",
  "policyRatchets",
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnetFormat",
]);

const STATIC_ANALYSIS_KEYS = new Set([
  "osvScanner",
  "biome",
  "biomeIncludePlugins",
  "ruff",
  "golangci",
  "knip",
  "vulture",
  "astGrep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
]);

const MODE_KEYS = new Set([
  "maxFileLinesMode",
  "policyRatchetsMode",
  "osvScannerMode",
  "biomeMode",
  "ruffMode",
  "golangciMode",
  "knipMode",
  "vultureMode",
  "astGrepMode",
  "tyMode",
  "hadolintMode",
  "yamllintMode",
  "tombiMode",
]);

const STRING_KEYS = new Set([
  "shellExtraExcludeCodes",
  "typosExclude",
  "typosPaths",
  "editorconfigExclude",
  "machineSpecificPathsExclude",
  "commentHygieneExclude",
  "lycheeOfflineExclude",
  "checkJsonschemaFiles",
  "checkJsonschemaBuiltinSchema",
  "commentLintMaxFindings",
]);

export const WORKFLOW_POLICY_MODES = ["advisory", "enforcing"] as const;

const ENUM_KEYS = new Map<string, readonly string[]>([
  ["commentLintScope", ["diff", "repo"]],
  ["workflowPolicies", WORKFLOW_POLICY_MODES],
]);

const STRING_OR_ARRAY_KEYS = new Set([
  "markdownGlobs",
  "markdownExtraGlobs",
  "shellGlobs",
]);

function readStringOrArray(
  value: unknown,
  fieldPath: string,
  rejections: Rejection[],
): StringOrStringArray | undefined {
  if (typeof value === "string") return value;
  if (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    return value;
  }
  rejections.push({
    path: fieldPath,
    message: "Expected string or array of non-empty strings",
    code: "invalid-string-or-array",
  });
  return undefined;
}

export function parseRunChecksConfig(
  raw: unknown,
  rejections: Rejection[],
): RunChecksConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.runChecks",
      message: "Expected checks.runChecks to be an object",
      code: "invalid-object",
    });
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const fieldPath = `checks.runChecks.${key}`;
    if (CHECK_SWITCH_KEYS.has(key)) {
      const isOn = parseCheckSwitch(value, fieldPath, rejections);
      if (isOn !== undefined) out[key] = isOn;
      continue;
    }
    if (STATIC_ANALYSIS_KEYS.has(key)) {
      if (typeof value === "boolean") {
        out[key] = value;
      } else {
        rejections.push({
          path: fieldPath,
          message: isPlainObject(value)
            ? "Expected true or false. Fix: write the object under this tool's name in checks.staticAnalysis.tools, and delete this setting. Not a fix: false without its reason"
            : "Expected boolean value",
          code: "invalid-boolean",
        });
      }
      continue;
    }
    if (MODE_KEYS.has(key)) {
      if (
        typeof value === "string" &&
        STATIC_ANALYSIS_MODES.has(value as StaticAnalysisMode)
      ) {
        out[key] = value;
      } else {
        rejections.push({
          path: fieldPath,
          message: "Expected mode to be auto, enforcing, or advisory",
          code: "invalid-enum",
        });
      }
      continue;
    }
    const allowedValues = ENUM_KEYS.get(key);
    if (allowedValues !== undefined) {
      if (typeof value === "string" && allowedValues.includes(value)) {
        out[key] = value;
      } else {
        rejections.push({
          path: fieldPath,
          message: `Expected ${allowedValues.map((allowed) => `"${allowed}"`).join(" or ")}`,
          code: "invalid-enum",
        });
      }
      continue;
    }
    if (STRING_KEYS.has(key)) {
      if (
        key === "commentLintMaxFindings" &&
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 0
      ) {
        out[key] = String(value);
      } else if (typeof value === "string") {
        out[key] = value;
      } else {
        rejections.push({
          path: fieldPath,
          message: "Expected string",
          code: "invalid-string",
        });
      }
      continue;
    }
    if (STRING_OR_ARRAY_KEYS.has(key)) {
      const parsed = readStringOrArray(value, fieldPath, rejections);
      if (parsed !== undefined) out[key] = parsed;
      continue;
    }
    rejections.push({
      path: fieldPath,
      message: unknownKeyMessage("runChecks property", key),
      code: "unknown-property",
    });
  }
  return out as RunChecksConfig;
}
