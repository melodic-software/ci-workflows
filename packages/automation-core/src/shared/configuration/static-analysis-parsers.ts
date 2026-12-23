import type {
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
} from "#shared/kernel/index.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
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
]);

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
  const enabled = readOptionalBoolean(raw, "enabled", path, rejections);
  const mode = parseStaticAnalysisMode(raw, path, rejections);
  const includePlugins = readOptionalBoolean(
    raw,
    "includePlugins",
    path,
    rejections,
  );
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(mode === undefined ? {} : { mode }),
    ...(includePlugins === undefined ? {} : { includePlugins }),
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
    const parsed = parseStaticAnalysisToolEntry(entry, entryPath, rejections);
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
