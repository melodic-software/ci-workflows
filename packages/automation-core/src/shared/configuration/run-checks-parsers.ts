import type {
  RunChecksConfig,
  StaticAnalysisMode,
  StringOrStringArray,
} from "#shared/kernel/index.ts";
import type { Rejection } from "./types.ts";
import { isPlainObject } from "./validators.ts";

const VALID_MODES = new Set<StaticAnalysisMode>([
  "auto",
  "enforcing",
  "advisory",
]);

const BOOLEAN_KEYS = new Set([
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
  "maxFileLinesStrictRatchet",
  "policyRatchets",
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
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnetFormat",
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
  "commentLintScope",
  "commentLintMaxFindings",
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
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value === "boolean") {
        out[key] = value;
      } else {
        rejections.push({
          path: fieldPath,
          message: "Expected boolean value",
          code: "invalid-boolean",
        });
      }
      continue;
    }
    if (MODE_KEYS.has(key)) {
      if (
        typeof value === "string" &&
        VALID_MODES.has(value as StaticAnalysisMode)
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
    if (STRING_KEYS.has(key)) {
      if (
        key === "commentLintMaxFindings" &&
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 0
      ) {
        out[key] = String(value);
      } else if (typeof value === "string") {
        if (
          key === "commentLintScope" &&
          value !== "diff" &&
          value !== "repo"
        ) {
          rejections.push({
            path: fieldPath,
            message: 'Expected "diff" or "repo"',
            code: "invalid-enum",
          });
        } else {
          out[key] = value;
        }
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
      message: `Unknown runChecks property '${key}'`,
      code: "unknown-property",
    });
  }
  return out as RunChecksConfig;
}
