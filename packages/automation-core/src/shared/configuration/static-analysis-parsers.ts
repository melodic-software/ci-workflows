import type {
  StaticAnalysisChecksConfig,
  StaticAnalysisExclusion,
  StaticAnalysisMode,
  StaticAnalysisToolConfig,
} from "#shared/kernel/index.ts";

import { parseCheckOffReason, parseRuleOffReason } from "./check-off-reason.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  acceptsObject,
  ConfigValidationError,
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  readCheckSwitch,
  readOptionalBoolean,
  readOptionalEnumValue,
  rejectKeysOutside,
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
  "gdscript",
  "sqruff",
  "jq",
  "gltf",
  "json-syntax",
  "psscriptanalyzer",
]);

export const FILE_SCOPED_STATIC_ANALYSIS_TOOLS = [
  "biome",
  "ruff",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "gdscript",
  "sqruff",
  "jq",
  "gltf",
] as const;

export const CHECKS_WITH_EXCLUSIONS = [
  ...FILE_SCOPED_STATIC_ANALYSIS_TOOLS,
  "psscriptanalyzer",
] as const;

const EXCLUSION_TOOL_IDS: ReadonlySet<string> = new Set([...CHECKS_WITH_EXCLUSIONS, "json-syntax"]);

const UNSUPPORTED_SETTINGS: Readonly<Record<string, readonly string[]>> = {
  psscriptanalyzer: ["mode", "includePlugins"],
};

const EXCLUSION_KEYS = new Set(["glob", "rule", "reason"]);

const unknownExclusionKeyMessage = (key: string) =>
  `Unknown exclude key "${key}". Fix: spell it "glob", "rule" or "reason", whichever it means; delete it only when it means none of them. Not a fix: deleting a misspelled "rule", because the entry then leaves out the files for every rule`;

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
    const entryPath = `${path}[${String(index)}]`;
    if (isPlainObject(entry))
      rejectKeysOutside(entry, EXCLUSION_KEYS, entryPath, rejections, unknownExclusionKeyMessage);
    if (
      isPlainObject(entry) &&
      hasText(entry.glob) &&
      hasText(entry.reason) &&
      (entry.rule === undefined || hasText(entry.rule))
    ) {
      const glob = entry.glob.trim();
      if (entry.rule === undefined) return [{ glob, reason: entry.reason.trim() }];
      const reason = parseRuleOffReason(entry.reason, entryPath, rejections);
      return reason === undefined ? [] : [{ glob, rule: entry.rule.trim(), reason }];
    }
    rejections.push({
      path: entryPath,
      message:
        'Expected "glob" and "reason", and "rule" only to leave out one rule, none of them blank. Fix: put the files in "glob", the rule name that the log prints in "rule", and "<category>: <why>: <link to the evidence>" in "reason". Not a fix: a placeholder reason',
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
  if (EXCLUSION_TOOL_IDS.has(toolId)) return parseStaticAnalysisExclusions(raw, path, rejections);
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
  if (!acceptsObject(raw, path, toolId, rejections)) return undefined;
  rejectUnknownKeys(raw, TOOL_KEYS, path, rejections, "static analysis setting");
  for (const setting of UNSUPPORTED_SETTINGS[toolId] ?? []) {
    if (raw[setting] === undefined) continue;
    rejections.push({
      path: `${path}.${setting}`,
      message: `${toolId} has no ${setting}: every finding blocks. Fix: remove the setting and correct the findings. Not a fix: turning ${toolId} off, or an exclusion for code that can be corrected`,
      code: "unknown-property",
    });
  }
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
  if (!acceptsObject(rawTools, "checks.staticAnalysis.tools", "tools", rejections))
    return undefined;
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
  if (!acceptsObject(raw, "checks.staticAnalysis", "staticAnalysis", rejections)) return undefined;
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
