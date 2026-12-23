import type {
  StaticAnalysisExclusion,
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
} from "#shared/kernel/index.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  ConfigValidationError,
  isPlainObject,
  readOptionalBoolean,
  readOptionalEnum,
  STATIC_ANALYSIS_MODES,
} from "./validators.ts";

const STATIC_ANALYSIS_TOOL_IDS = new Set([
  "osv-scanner",
  "biome",
  "ruff",
  "golangci",
  "knip",
  "vulture",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "psscriptanalyzer",
]);

export const FILE_SCOPED_STATIC_ANALYSIS_TOOLS = [
  "biome",
  "ruff",
  "vulture",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
] as const;

export const CHECKS_WITH_EXCLUSIONS = [
  ...FILE_SCOPED_STATIC_ANALYSIS_TOOLS,
  "psscriptanalyzer",
] as const;

const UNSUPPORTED_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  psscriptanalyzer: ["mode", "includePlugins"],
};

const EXCLUSION_KEYS = new Set(["glob", "rule", "reason"]);

const hasText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

function parseStaticAnalysisExclusions(
  raw: unknown,
  path: string,
  rejections: Rejection[],
): readonly StaticAnalysisExclusion[] {
  if (!Array.isArray(raw)) {
    rejections.push({
      path,
      message:
        'Expected an array of {"glob", "reason"} objects, each with an optional "rule". Fix: write one object per glob. Not a fix: a plain list of globs, because each needs its reason',
      code: "invalid-array",
    });
    return [];
  }
  return raw.flatMap((entry: unknown, index) => {
    if (
      isPlainObject(entry) &&
      hasText(entry.glob) &&
      hasText(entry.reason) &&
      (entry.rule === undefined || hasText(entry.rule)) &&
      Object.keys(entry).every((key) => EXCLUSION_KEYS.has(key))
    ) {
      return [
        {
          glob: entry.glob.trim(),
          ...(entry.rule === undefined ? {} : { rule: entry.rule.trim() }),
          reason: entry.reason.trim(),
        },
      ];
    }
    rejections.push({
      path: `${path}[${String(index)}]`,
      message:
        'Expected "glob" and "reason", and "rule" only to leave out one rule, none of them blank. Fix: put the files in "glob", the name that the log prints in brackets in "rule", and why in "reason". Not a fix: a placeholder reason',
      code: "invalid-object",
    });
    return [];
  });
}

export function requireStaticAnalysisExclusions(
  raw: unknown,
  path: string,
): readonly StaticAnalysisExclusion[] {
  const rejections: Rejection[] = [];
  const exclusions = parseStaticAnalysisExclusions(raw, path, rejections);
  if (rejections.length === 0) return exclusions;
  throw new ConfigValidationError(
    rejections,
    rejections.map(({ path: at, message }) => `${at}: ${message}`).join("; "),
  );
}

function parseToolExclusions(
  toolId: string,
  raw: unknown,
  path: string,
  rejections: Rejection[],
): readonly StaticAnalysisExclusion[] | undefined {
  if (raw === undefined) return undefined;
  if ((CHECKS_WITH_EXCLUSIONS as readonly string[]).includes(toolId))
    return parseStaticAnalysisExclusions(raw, path, rejections);
  rejections.push({
    path,
    message: `${toolId} reads the repository as a whole and takes no exclude list. Fix: remove it and correct what ${toolId} reports. Not a fix: turning ${toolId} off`,
    code: "unknown-property",
  });
  return undefined;
}

function parseStaticAnalysisMode(
  raw: Readonly<Record<string, unknown>>,
  path: string,
  rejections: Rejection[],
): StaticAnalysisMode | undefined {
  return readOptionalEnum(
    raw,
    "mode",
    path,
    {
      allowed: STATIC_ANALYSIS_MODES,
      message:
        "Expected staticAnalysis mode to be auto, enforcing, or advisory",
    },
    rejections,
  );
}

function parseStaticAnalysisToolEntry(
  toolId: string,
  raw: unknown,
  path: string,
  rejections: Rejection[],
) {
  if (!isPlainObject(raw)) {
    rejections.push({
      path,
      message: "Expected staticAnalysis tool entry to be an object",
      code: "invalid-object",
    });
    return undefined;
  }
  for (const setting of UNSUPPORTED_SETTINGS[toolId] ?? []) {
    if (raw[setting] === undefined) continue;
    rejections.push({
      path: `${path}.${setting}`,
      message: `${toolId} has no ${setting}: every finding blocks. Fix: remove the setting, and correct the findings or leave out one rule with "exclude". Not a fix: turning ${toolId} off`,
      code: "unknown-property",
    });
  }
  const enabled = readOptionalBoolean(raw, "enabled", path, rejections);
  const mode = parseStaticAnalysisMode(raw, path, rejections);
  const includePlugins = readOptionalBoolean(
    raw,
    "includePlugins",
    path,
    rejections,
  );
  const exclude = parseToolExclusions(
    toolId,
    raw.exclude,
    `${path}.exclude`,
    rejections,
  );
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(mode === undefined ? {} : { mode }),
    ...(includePlugins === undefined ? {} : { includePlugins }),
    ...(exclude === undefined ? {} : { exclude }),
  };
}

function parseStaticAnalysisToolsMap(
  rawTools: unknown,
  rejections: Rejection[],
) {
  if (rawTools === undefined) return undefined;
  if (!isPlainObject(rawTools)) {
    rejections.push({
      path: "checks.staticAnalysis.tools",
      message: "Expected checks.staticAnalysis.tools to be an object",
      code: "invalid-object",
    });
    return undefined;
  }
  const tools: Record<string, StaticAnalysisToolConfig> = {};
  for (const [toolId, entry] of Object.entries(rawTools)) {
    const entryPath = `checks.staticAnalysis.tools.${toolId}`;
    if (!STATIC_ANALYSIS_TOOL_IDS.has(toolId)) {
      rejections.push({
        path: entryPath,
        message: `Unknown staticAnalysis tool '${toolId}'`,
        code: "invalid-enum",
      });
      continue;
    }
    const parsed = parseStaticAnalysisToolEntry(
      toolId,
      entry,
      entryPath,
      rejections,
    );
    if (parsed !== undefined) tools[toolId] = parsed;
  }
  return tools;
}

/** Parse `checks.staticAnalysis` configuration from `automation.json`. */
export function parseStaticAnalysisChecksConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["checks"]["staticAnalysis"] {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.staticAnalysis",
      message: "Expected checks.staticAnalysis to be an object",
      code: "invalid-object",
    });
    return undefined;
  }
  const mode = parseStaticAnalysisMode(
    raw,
    "checks.staticAnalysis",
    rejections,
  );
  const tools = parseStaticAnalysisToolsMap(raw.tools, rejections);
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(tools === undefined ? {} : { tools }),
  };
}
