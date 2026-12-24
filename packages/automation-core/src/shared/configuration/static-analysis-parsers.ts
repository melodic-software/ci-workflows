import type {
  StaticAnalysisChecksConfig,
  StaticAnalysisExclusion,
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
} from "#shared/kernel/index.ts";

import { parseCheckOffReason } from "./check-off-reason.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  ConfigValidationError,
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  readCheckSwitch,
  readOptionalBoolean,
  readOptionalEnumValue,
  rejectUnknownKeys,
  STATIC_ANALYSIS_MODES,
  unknownKeyMessage,
} from "./validators.ts";

const STATIC_ANALYSIS_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "tools",
] satisfies (keyof StaticAnalysisChecksConfig)[]);

const TOOL_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "reason",
  "mode",
  "includePlugins",
  "exclude",
] satisfies (keyof StaticAnalysisToolConfig)[]);

const STATIC_ANALYSIS_TOOL_IDS = new Set([
  "osv-scanner",
  "biome",
  "ruff",
  "golangci",
  "knip",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
]);

export const FILE_SCOPED_STATIC_ANALYSIS_TOOLS = [
  "biome",
  "ruff",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
] as const;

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
        'Expected an array of {"glob", "reason"} objects. Fix: write one object per glob. Not a fix: a plain list of globs, because each needs its reason',
      code: "invalid-array",
    });
    return [];
  }
  return raw.flatMap((entry: unknown, index) => {
    if (
      isPlainObject(entry) &&
      hasText(entry.glob) &&
      hasText(entry.reason) &&
      Object.keys(entry).length === 2
    ) {
      return [{ glob: entry.glob.trim(), reason: entry.reason.trim() }];
    }
    rejections.push({
      path: `${path}[${String(index)}]`,
      message:
        'Expected only "glob" and "reason", neither of them blank. Fix: put the files in "glob" and why the tool cannot read them in "reason". Not a fix: a placeholder reason',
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
  if ((FILE_SCOPED_STATIC_ANALYSIS_TOOLS as readonly string[]).includes(toolId))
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
  return readOptionalEnumValue(
    raw.mode,
    `${path}.mode`,
    {
      allowed: STATIC_ANALYSIS_MODES,
      label: "static analysis mode",
      notAFix: DEFAULT_THEN_APPLIES,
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
  rejectUnknownKeys(raw, TOOL_KEYS, path, rejections, "static analysis setting");
  const enabled =
    raw.enabled === undefined
      ? undefined
      : readCheckSwitch(raw.enabled, `${path}.enabled`, rejections);
  const reason = parseCheckOffReason(raw, path, rejections);
  const mode = parseStaticAnalysisMode(raw, path, rejections);
  const includePlugins = readOptionalBoolean(raw, "includePlugins", path, rejections);
  const exclude = parseToolExclusions(toolId, raw.exclude, `${path}.exclude`, rejections);
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(reason === undefined ? {} : { reason }),
    ...(mode === undefined ? {} : { mode }),
    ...(includePlugins === undefined ? {} : { includePlugins }),
    ...(exclude === undefined ? {} : { exclude }),
  };
}

function parseStaticAnalysisToolsMap(rawTools: unknown, rejections: Rejection[]) {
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
        message: unknownKeyMessage("static analysis tool", toolId),
        code: "invalid-enum",
      });
      continue;
    }
    const parsed = parseStaticAnalysisToolEntry(toolId, entry, entryPath, rejections);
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
  rejectUnknownKeys(
    raw,
    STATIC_ANALYSIS_KEYS,
    "checks.staticAnalysis",
    rejections,
    "staticAnalysis property",
  );
  const mode = parseStaticAnalysisMode(raw, "checks.staticAnalysis", rejections);
  const tools = parseStaticAnalysisToolsMap(raw.tools, rejections);
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(tools === undefined ? {} : { tools }),
  };
}
