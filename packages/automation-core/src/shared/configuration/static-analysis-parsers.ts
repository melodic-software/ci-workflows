import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalString,
} from "./validators.ts";

const STATIC_ANALYSIS_MODES = new Set<"auto" | "enforcing" | "advisory">([
  "auto",
  "enforcing",
  "advisory",
]);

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
  raw: Record<string, unknown>,
  field: string,
  path: string,
  rejections: Rejection[],
): "auto" | "enforcing" | "advisory" | undefined {
  const value = readOptionalString(raw, field, path, rejections);
  if (value === undefined) return undefined;
  if (STATIC_ANALYSIS_MODES.has(value as "auto" | "enforcing" | "advisory")) {
    return value as "auto" | "enforcing" | "advisory";
  }
  rejections.push({
    path: `${path}.${field}`,
    message: "Expected staticAnalysis mode to be auto, enforcing, or advisory",
    code: "invalid-enum",
  });
  return undefined;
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
  const mode = parseStaticAnalysisMode(raw, "mode", path, rejections);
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
  const tools: Record<
    string,
    {
      readonly enabled?: boolean;
      readonly mode?: "auto" | "enforcing" | "advisory";
      readonly includePlugins?: boolean;
    }
  > = {};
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
    "mode",
    "checks.staticAnalysis",
    rejections,
  );
  const tools = parseStaticAnalysisToolsMap(raw.tools, rejections);
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(tools === undefined ? {} : { tools }),
  };
}
