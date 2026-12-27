import {
  CHECKS_WITH_EXCLUSIONS,
  FILE_SCOPED_STATIC_ANALYSIS_TOOLS,
  requireStaticAnalysisExclusions,
} from "#automation-core/config";

import { parseOptionsObject } from "../../scripts/merge-action-options.mts";
import { readBaseDocument } from "./base-document.ts";
import { type CheckDefaults, STATIC_ANALYSIS_TOOLS } from "./check-defaults.ts";
import {
  OPTIONAL_REPO_CODE_CHECKS,
  REPO_CODE_CHECKS,
  STANDARDS_READING_CHECKS,
} from "./check-detection.ts";
import {
  BASE_MARKDOWN_GLOB,
  CHECK_TOGGLE_KEYS,
  type CheckMode,
  coerceBoolean,
  coerceCommentLintMaxFindings,
  coerceCommentLintScope,
  coerceGlobList,
  coerceMode,
  coerceString,
  configCandidates,
  DEFAULT_TYPOS_PATHS,
  extractRepositoryLayer,
  MODE_KEYS,
  type RunChecksExecutionMode,
  STRING_DEFAULTS,
} from "./option-coercion.ts";
import {
  exclusionsOfWholeFiles,
  listEntries,
  type Settings,
  writeExclusions,
} from "./strictest-settings.ts";

export interface ResolveRunChecksParams {
  readonly rootDir?: string;
  readonly configPath?: string;
  readonly optionsJson?: string;
  readonly runManagedFilesGuard?: boolean | string;
  readonly executionMode?: string;
  readonly baseRef?: string;
  readonly isPrivate?: boolean;
  readonly eventName?: string;
  readonly checkDefaults?: CheckDefaults;
}

export interface ResolutionLayers {
  readonly options: Readonly<Record<string, unknown>>;
  readonly automation: Readonly<Record<string, unknown>>;
  readonly defaults: Readonly<Record<string, unknown>>;
}

export interface BaseSettings {
  readonly settings: Settings;
  readonly layer: Readonly<Record<string, unknown>>;
  readonly source: string;
  readonly warning: string;
}

export type SettingsFromLayer = (layer: Readonly<Record<string, unknown>>) => Settings;

export const POLICY_DOC =
  "https://github.com/melodic-software/ci-workflows/blob/main/docs/automation-policy.md";
export const SETTINGS_GUIDE = `${POLICY_DOC}#a-change-cannot-loosen-its-own-checks`;
export const BROKEN_CHECK_GUIDE = `${POLICY_DOC}#when-a-check-itself-is-broken`;
const REPAIR_ADVICE = `Fix: correct that file, in this change or another. If a check that this turns on, or whose exclusions it drops, then fails on code the repair does not touch, an organization owner merges the repair: ${BROKEN_CHECK_GUIDE}. Not a fix: deleting the file.`;

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function resolveBooleanOption(
  key: string,
  defaultValue: boolean,
  layers: ResolutionLayers,
): boolean {
  if (Object.hasOwn(layers.options, key)) {
    return coerceBoolean(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceBoolean(layers.automation[key], `automation.json "${key}"`);
  }
  return defaultValue;
}

function resolveModeOption(key: string, layers: ResolutionLayers): CheckMode {
  if (Object.hasOwn(layers.options, key)) {
    return coerceMode(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceMode(layers.automation[key], `automation.json "${key}"`);
  }
  return coerceMode(layers.defaults[key] ?? "auto", `check-defaults.json "${key}"`);
}

function resolveCoercedStringOption(
  key: string,
  defaultValue: string,
  layers: ResolutionLayers,
  coerce: (value: unknown, label: string) => string,
): string {
  if (Object.hasOwn(layers.options, key)) {
    return coerce(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerce(layers.automation[key], `automation.json "${key}"`);
  }
  return defaultValue;
}

function resolveGlobOption(key: string, separator: string, layers: ResolutionLayers): string {
  if (Object.hasOwn(layers.options, key)) {
    return coerceGlobList(layers.options[key], separator, `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceGlobList(layers.automation[key], separator, `automation.json "${key}"`);
  }
  return "";
}

function resolveExclusions(tool: string, layers: ResolutionLayers): string {
  const key = `${tool}-exclude`;
  if (Object.hasOwn(layers.options, key)) {
    return writeExclusions(
      requireStaticAnalysisExclusions(layers.options[key], `options-json "${key}"`),
    );
  }
  if (Object.hasOwn(layers.automation, key)) {
    return writeExclusions(
      requireStaticAnalysisExclusions(
        layers.automation[key],
        `automation.json checks.staticAnalysis.tools.${tool}.exclude`,
      ),
    );
  }
  return "";
}

function resolveMarkdownGlobsFromLayer(
  layer: Readonly<Record<string, unknown>>,
  sourceLabel: string,
): { readonly markdownGlobs: string; readonly markdownExtraGlobs: string } | undefined {
  if (Object.hasOwn(layer, "markdown-globs")) {
    const globs = coerceGlobList(layer["markdown-globs"], " ", `${sourceLabel} "markdown-globs"`);
    if (globs !== "") {
      return { markdownGlobs: globs, markdownExtraGlobs: "" };
    }
  }
  if (Object.hasOwn(layer, "markdown-extra-globs")) {
    const extra = coerceGlobList(
      layer["markdown-extra-globs"],
      " ",
      `${sourceLabel} "markdown-extra-globs"`,
    );
    return {
      markdownGlobs: extra === "" ? BASE_MARKDOWN_GLOB : `${BASE_MARKDOWN_GLOB} ${extra}`,
      markdownExtraGlobs: extra,
    };
  }
  return undefined;
}

function resolveMarkdownGlobs(layers: ResolutionLayers): {
  readonly markdownGlobs: string;
  readonly markdownExtraGlobs: string;
} {
  return (
    resolveMarkdownGlobsFromLayer(layers.options, "options-json") ??
    resolveMarkdownGlobsFromLayer(layers.automation, "automation.json") ?? {
      markdownGlobs: BASE_MARKDOWN_GLOB,
      markdownExtraGlobs: "",
    }
  );
}

function buildStaticAnalysisOptionsJson(settings: Settings, tools: readonly string[]): string {
  const payload: Record<string, string> = {
    tools: tools.join(","),
    "biome-include-plugins": settings["biome-include-plugins"] ?? "false",
  };
  for (const tool of tools) {
    payload[`${tool}-enabled`] = settings[tool] ?? "false";
    payload[`${tool}-mode`] = settings[`${tool}-mode`] ?? "auto";
    const exclusions = settings[`${tool}-exclude`];
    if (exclusions) payload[`${tool}-exclude`] = exclusions;
  }
  return JSON.stringify(payload);
}

const isEnabledFlag = (value: boolean | string | undefined): boolean => String(value) === "true";

function resolveToggles(
  layers: ResolutionLayers,
  params: ResolveRunChecksParams,
): Record<string, string> {
  const switchedOnByInput: ReadonlySet<string> = new Set(
    isEnabledFlag(params.runManagedFilesGuard) ? ["managed-files-guard"] : [],
  );
  const toggles: Record<string, string> = {};
  for (const key of CHECK_TOGGLE_KEYS) {
    const isOnByDefault = switchedOnByInput.has(key) || Boolean(layers.defaults[key]);
    toggles[key] = String(resolveBooleanOption(key, isOnByDefault, layers));
  }
  return toggles;
}

const STRING_COERCERS: Readonly<Record<string, (value: unknown, label: string) => string>> = {
  "comment-lint-scope": coerceCommentLintScope,
  "comment-lint-max-findings": coerceCommentLintMaxFindings,
};

function applyStringDefaults(settings: Record<string, string>, layers: ResolutionLayers): void {
  for (const [key, defaultValue] of Object.entries(STRING_DEFAULTS)) {
    if (key === "markdown-extra-globs") continue;
    const coerce = STRING_COERCERS[key] ?? coerceString;
    settings[key] = resolveCoercedStringOption(key, defaultValue, layers, coerce);
  }
}

export function resolveSettings(
  layers: ResolutionLayers,
  detectedChecks: ReadonlySet<string>,
  params: ResolveRunChecksParams,
): Settings {
  const settings = resolveToggles(layers, params);
  for (const key of OPTIONAL_REPO_CODE_CHECKS) {
    const hasExplicitSetting =
      Object.hasOwn(layers.options, key) || Object.hasOwn(layers.automation, key);
    const resolved = hasExplicitSetting
      ? resolveBooleanOption(key, false, layers)
      : detectedChecks.has(key);
    settings[key] = String(resolved);
  }
  for (const key of MODE_KEYS) {
    settings[key] = resolveModeOption(key, layers);
  }
  applyStringDefaults(settings, layers);
  for (const tool of CHECKS_WITH_EXCLUSIONS) {
    settings[`${tool}-exclude`] = resolveExclusions(tool, layers);
  }
  const { markdownGlobs, markdownExtraGlobs } = resolveMarkdownGlobs(layers);
  settings["markdown-globs"] = markdownGlobs;
  settings["markdown-extra-globs"] = markdownExtraGlobs;
  settings["shell-globs"] = resolveGlobOption("shell-globs", "\n", layers);
  settings["typos-paths"] = settings["typos-paths"]?.trim() || DEFAULT_TYPOS_PATHS;
  return settings;
}

function typosOptions(settings: Settings): Record<string, string> {
  const paths = settings["typos-paths"] ?? DEFAULT_TYPOS_PATHS;
  const exclude = settings["typos-exclude"] ?? "";
  return {
    ...(paths === DEFAULT_TYPOS_PATHS ? {} : { paths }),
    ...(exclude === "" ? {} : { exclude }),
  };
}

export function deriveJobOutputs(
  settings: Settings,
  executionMode: RunChecksExecutionMode,
): Record<string, string> {
  const shellcheckPayload: Record<string, string> = {};
  if (settings["shell-globs"]) {
    shellcheckPayload["extra-globs"] = settings["shell-globs"];
  }
  if (settings["shell-extra-exclude-codes"]) {
    shellcheckPayload["extra-exclude-codes"] = settings["shell-extra-exclude-codes"];
  }
  const inRepoCodeJob = (check: string) => REPO_CODE_CHECKS.includes(check);
  const readsStandards = (checks: readonly string[]) =>
    String(checks.some((key) => settings[key] === "true"));
  const runRepoCodeInline = executionMode === "single";
  return {
    "shellcheck-options-json": JSON.stringify(shellcheckPayload),
    "typos-options-json": JSON.stringify(typosOptions(settings)),
    "editorconfig-exclude": listEntries(settings["editorconfig-exclude"] ?? "").join("|"),
    "needs-standards": readsStandards(
      runRepoCodeInline
        ? STANDARDS_READING_CHECKS
        : STANDARDS_READING_CHECKS.filter((check) => !inRepoCodeJob(check)),
    ),
    "repo-code-needs-standards": readsStandards(STANDARDS_READING_CHECKS.filter(inRepoCodeJob)),
    "osv-scanner-options-json": buildStaticAnalysisOptionsJson(
      settings,
      STATIC_ANALYSIS_TOOLS.filter((tool) => !inRepoCodeJob(tool)),
    ),
    "repo-code-static-analysis-options-json": buildStaticAnalysisOptionsJson(
      settings,
      STATIC_ANALYSIS_TOOLS.filter(inRepoCodeJob),
    ),
  };
}

function separateInvalidSettings(
  layer: Readonly<Record<string, unknown>>,
  settingsFrom: SettingsFromLayer,
): { valid: Record<string, unknown>; problems: string[] } {
  const valid: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [key, value] of Object.entries(layer)) {
    try {
      settingsFrom({ [key]: value });
      valid[key] = value;
    } catch (error) {
      problems.push(messageOf(error));
    }
  }
  return { valid, problems };
}

export function resolveBaseSettings(
  rootDir: string,
  baseRef: string,
  configPath: string,
  settingsFrom: SettingsFromLayer,
  head: Settings,
): BaseSettings {
  const shippedDefaults = { settings: settingsFrom({}), layer: {} };
  const base = readBaseDocument(rootDir, baseRef, configCandidates(configPath));
  if (!base) {
    const headExclusions = FILE_SCOPED_STATIC_ANALYSIS_TOOLS.map((tool) => [
      `${tool}-exclude`,
      exclusionsOfWholeFiles(head[`${tool}-exclude`] ?? ""),
    ]);
    return {
      ...shippedDefaults,
      settings: {
        ...shippedDefaults.settings,
        ...Object.fromEntries(headExclusions),
      },
      source: `the shipped defaults, because the base branch has no ${configPath}`,
      warning: "",
    };
  }
  let document: Record<string, unknown>;
  try {
    document = parseOptionsObject(base.text, base.source);
  } catch (error) {
    return {
      ...shippedDefaults,
      source: `the shipped defaults, because ${base.source} is invalid`,
      warning: `${messageOf(error)}. The shipped defaults stand in for the whole file. ${REPAIR_ADVICE}`,
    };
  }
  const { valid, problems } = separateInvalidSettings(
    extractRepositoryLayer(document),
    settingsFrom,
  );
  return {
    settings: settingsFrom(valid),
    layer: valid,
    source: base.source,
    warning:
      problems.length === 0
        ? ""
        : `${base.source} has invalid settings: ${problems.join("; ")}. The shipped default stands in for each; the other settings still apply. ${REPAIR_ADVICE}`,
  };
}
