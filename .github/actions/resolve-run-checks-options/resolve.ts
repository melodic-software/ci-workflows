import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  CHECKS_WITH_EXCLUSIONS,
  FILE_SCOPED_STATIC_ANALYSIS_TOOLS,
  requireStaticAnalysisExclusions,
} from "#automation-core/config";

import { parseOptionsObject } from "../../scripts/merge-action-options.mts";
import workflowCommands from "../../scripts/workflow-commands.cjs";
import { listRepoFiles, TY_PATTERN } from "../check-static-analysis/tools/git-snapshots.mjs";
import { isOnBaseBranch, readBaseDocument, readBaseText } from "./base-document.ts";
import {
  CHECK_TOGGLES,
  type CheckDefaults,
  readCheckDefaults,
  STATIC_ANALYSIS_TOOLS,
  togglesWithoutDefault,
} from "./check-defaults.ts";
import {
  exclusionsOfWholeFiles,
  listEntries,
  MODES_BY_STRICTNESS,
  type Settings,
  settingsKeptFromBase,
  strictestSettings,
  writeExclusions,
} from "./strictest-settings.ts";
import { findTscInput } from "./tsconfig-scope.ts";
import { describeUnexplainedSwitches, listUnexplainedSwitches } from "./unexplained-switches.ts";
import { settingsForEvent } from "./whole-repository-events.ts";

const RUNNER_POLICY_FILE = ".github/runner-policy.json";

export type CheckMode = (typeof MODES_BY_STRICTNESS)[number];
export type RunChecksExecutionMode = "single" | "split";

const VALID_EXECUTION_MODES = new Set<RunChecksExecutionMode>(["single", "split"]);

function coerceExecutionMode(value: string | undefined): RunChecksExecutionMode {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") return "split";
  if (VALID_EXECUTION_MODES.has(trimmed as RunChecksExecutionMode)) {
    return trimmed as RunChecksExecutionMode;
  }
  throw new Error(`execution-mode must be single or split, got "${trimmed}"`);
}

export interface ResolveRunChecksParams {
  readonly rootDir?: string;
  readonly configPath?: string;
  readonly optionsJson?: string;
  readonly runManagedFilesGuard?: boolean | string;
  readonly runZizmor?: boolean | string;
  readonly executionMode?: string;
  readonly baseRef?: string;
  readonly isPrivate?: boolean;
  readonly eventName?: string;
  readonly checkDefaults?: CheckDefaults;
}

export interface ResolvedRunChecks {
  readonly outputs: Record<string, string>;
  readonly keptFromBase: readonly string[];
  readonly baseSource: string;
  readonly baseWarning: string;
  readonly removedConfigs: readonly RemovedConfig[];
  readonly unexplainedSwitches: readonly string[];
  readonly togglesWithoutDefault: readonly string[];
}

interface RemovedConfig {
  readonly check: string;
  readonly setting: string;
  readonly file: string;
  readonly input: string | undefined;
}

const POLICY_DOC =
  "https://github.com/melodic-software/ci-workflows/blob/main/docs/automation-policy.md";
const SETTINGS_GUIDE = `${POLICY_DOC}#a-change-cannot-loosen-its-own-checks`;
const BROKEN_CHECK_GUIDE = `${POLICY_DOC}#when-a-check-itself-is-broken`;

const VALID_MODES = new Set<CheckMode>(MODES_BY_STRICTNESS);
const FORBIDDEN_KEYS = new Set(["token", "github-token", "gh-token"]);
const BASE_MARKDOWN_GLOB = "**/*.md";
const DEFAULT_TYPOS_PATHS = ".";

export const OPTIONAL_REPO_CODE_CHECKS = [
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnet-format",
] as const;

export const REPO_CODE_CHECKS: readonly string[] = [
  "markdown",
  "lychee-offline",
  ...STATIC_ANALYSIS_TOOLS.filter((tool) => tool !== "osv-scanner"),
  ...OPTIONAL_REPO_CODE_CHECKS,
];

export const STANDARDS_READING_CHECKS = [
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "lychee-offline",
  "max-file-lines",
  "policy-ratchets",
  "managed-files-guard",
  "zizmor",
  "biome",
  "ruff",
  "golangci",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "psscriptanalyzer",
] as const;

const CHECK_TOGGLE_KEYS: ReadonlySet<string> = new Set(CHECK_TOGGLES.map(camelToKebab));

const MODE_KEYS = [
  "max-file-lines-mode",
  "policy-ratchets-mode",
  "osv-scanner-mode",
  "biome-mode",
  "ruff-mode",
  "golangci-mode",
  "knip-mode",
  "ast-grep-mode",
  "ty-mode",
  "hadolint-mode",
  "yamllint-mode",
  "tombi-mode",
] as const;

const STRING_DEFAULTS: Readonly<Record<string, string>> = {
  "markdown-extra-globs": "",
  "shell-extra-exclude-codes": "",
  "typos-exclude": "",
  "typos-paths": DEFAULT_TYPOS_PATHS,
  "editorconfig-exclude": "",
  "machine-specific-paths-exclude": "",
  "comment-hygiene-exclude": "",
  "comment-lint-scope": "diff",
  "comment-lint-max-findings": "",
  "lychee-offline-exclude": "",
  "managed-files-guard-standards-ref": "main",
  "zizmor-paths": ".",
  "zizmor-fail-on-severity": "low",
  "zizmor-require-lockfile": "when-eligible",
  "workflow-policies": "enforcing",
  traceparent: "",
};

const VALID_COMMENT_LINT_SCOPES = new Set(["diff", "repo"]);
const POWERSHELL_SCRIPT = /\.psm?1$/iu;
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".work", "dist", "bin", "obj"]);

function findMatchingFile(
  dir: string,
  predicate: (fileName: string) => boolean,
  maxDepth: number,
): string | undefined {
  if (maxDepth < 0 || !fs.existsSync(dir)) return undefined;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const match = entries.find((entry) => entry.isFile() && predicate(entry.name));
  if (match) return match.name;
  if (maxDepth === 0) return undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_SCAN_DIRS.has(entry.name)) continue;
    const nested = findMatchingFile(path.join(dir, entry.name), predicate, maxDepth - 1);
    if (nested !== undefined) return `${entry.name}/${nested}`;
  }
  return undefined;
}

const findDotnetProject = (rootDir: string): string | undefined =>
  findMatchingFile(
    rootDir,
    (name) => name.endsWith(".sln") || name.endsWith(".slnx") || name.endsWith(".csproj"),
    2,
  );

interface ConfigFoundCheck {
  readonly setting: string;
  readonly file: string;
  readonly findInput: (rootDir: string, config: string) => string | undefined;
}

const CONFIG_FOUND_CHECKS: Readonly<Record<string, ConfigFoundCheck>> = {
  tsc: { setting: "tsc", file: "tsconfig.json", findInput: findTscInput },
  pyright: {
    setting: "pyright",
    file: "pyrightconfig.json",
    findInput: (rootDir) => listRepoFiles(rootDir).find((file) => TY_PATTERN.test(file)),
  },
  "dotnet-format": { setting: "dotnetFormat", file: "global.json", findInput: findDotnetProject },
};

function findRemovedConfigs(
  rootDir: string,
  baseRef: string,
  settings: Settings,
  setByName: Readonly<Record<string, unknown>>,
): RemovedConfig[] {
  if (baseRef === "") return [];
  return Object.entries(CONFIG_FOUND_CHECKS).flatMap(([check, { setting, file, findInput }]) => {
    const isLeftOff = settings[check] === "false" && Object.hasOwn(setByName, check);
    if (isLeftOff || fs.existsSync(path.join(rootDir, file))) return [];
    const config = readBaseText(rootDir, baseRef, file);
    if (config === undefined) return [];
    return [{ check, setting, file, input: findInput(rootDir, config) }];
  });
}

function detectOptionalRepoCodeCheck(rootDir: string, key: string): boolean {
  const configFile = CONFIG_FOUND_CHECKS[key]?.file;
  if (configFile && !fs.existsSync(path.join(rootDir, configFile))) {
    return false;
  }
  switch (key) {
    case "shfmt":
      return (
        findMatchingFile(rootDir, (name) => name.endsWith(".sh") || name.endsWith(".bash"), 3) !==
        undefined
      );
    case "psscriptanalyzer":
      return listRepoFiles(rootDir).some((file) => POWERSHELL_SCRIPT.test(file));
    case "dotnet-format":
      return findDotnetProject(rootDir) !== undefined;
    default:
      return configFile !== undefined;
  }
}

const TOOL_MAP_ALIASES: Readonly<Record<string, string>> = {
  "golangci-lint": "golangci",
  "markdownlint-cli2": "markdown",
  "include-plugins": "biome-include-plugins",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`);
}

const CALLER_ONLY_OPTIONS: ReadonlySet<string> = new Set([
  "managed-files-guard",
  "managed-files-guard-standards-ref",
  "zizmor",
  "zizmor-fail-on-severity",
  "zizmor-paths",
  "zizmor-require-lockfile",
]);

function normalizeKey(rawKey: string): string {
  const kebab = camelToKebab(rawKey);
  const aliased = TOOL_MAP_ALIASES[kebab] ?? kebab;
  if (aliased.endsWith("-enabled")) {
    const base = aliased.slice(0, -"-enabled".length);
    if (CHECK_TOGGLE_KEYS.has(base)) return base;
  }
  return aliased;
}

function normalizeObjectKeys(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    const canonical = normalizeKey(key);
    if (Object.hasOwn(raw, canonical) && key !== canonical) continue;
    out[canonical] = value;
  }
  return out;
}

function coerceBoolean(value: unknown, label: string): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  throw new Error(`${label} must be a boolean`);
}

function coerceMode(value: unknown, label: string): CheckMode {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (VALID_MODES.has(trimmed as CheckMode)) return trimmed as CheckMode;
  }
  throw new Error(`${label} must be auto, enforcing, or advisory`);
}

function coerceString(value: unknown, label: string): string {
  if (typeof value === "string") return value;
  throw new Error(`${label} must be a string`);
}

function coerceCommentLintScope(value: unknown, label: string): string {
  if (typeof value === "string" && VALID_COMMENT_LINT_SCOPES.has(value.trim())) {
    return value.trim();
  }
  throw new Error(`${label} must be diff or repo`);
}

function coerceCommentLintMaxFindings(value: unknown, label: string): string {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || /^\d+$/u.test(trimmed)) return trimmed;
  }
  throw new Error(`${label} must be a non-negative integer or empty string`);
}

function coerceGlobList(value: unknown, separator: string, label: string): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .join(separator);
  }
  throw new Error(`${label} must be a string or array of strings`);
}

function configCandidates(configPath: string): readonly string[] {
  return configPath === "automation.json"
    ? ["automation.json", ".github/automation.json"]
    : [configPath];
}

function loadAutomationDocument(
  rootDir: string,
  configPath: string,
): Record<string, unknown> | undefined {
  for (const candidate of configCandidates(configPath)) {
    const abs = path.resolve(rootDir, candidate);
    if (!fs.existsSync(abs)) continue;
    const rawText = fs.readFileSync(abs, "utf8");
    return parseOptionsObject(rawText, candidate);
  }
  return undefined;
}

function applyAutomationStaticAnalysis(
  checks: Readonly<Record<string, unknown>>,
  layer: Record<string, unknown>,
): void {
  const sa = checks.staticAnalysis;
  if (!isRecord(sa)) return;
  if (typeof sa.mode === "string" && VALID_MODES.has(sa.mode as CheckMode)) {
    for (const tool of STATIC_ANALYSIS_TOOLS) {
      layer[`${tool}-mode`] = sa.mode;
    }
  }
  if (!isRecord(sa.tools)) return;
  for (const [tool, entry] of Object.entries(sa.tools)) {
    if (!isRecord(entry)) continue;
    const key = normalizeKey(tool);
    if (typeof entry.enabled === "boolean") {
      layer[key] = entry.enabled;
    }
    if (typeof entry.mode === "string" && VALID_MODES.has(entry.mode as CheckMode)) {
      layer[`${key}-mode`] = entry.mode;
    }
    if (key === "biome" && typeof entry.includePlugins === "boolean") {
      layer["biome-include-plugins"] = entry.includePlugins;
    }
    if (entry.exclude !== undefined) layer[`${key}-exclude`] = entry.exclude;
  }
}

function extractAutomationLayer(
  doc: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!doc) return {};
  const checks = doc.checks;
  if (!isRecord(checks)) return {};
  const layer: Record<string, unknown> = {};
  applyAutomationStaticAnalysis(checks, layer);
  if (isRecord(checks.runChecks)) {
    const switches = Object.entries(checks.runChecks).map(([key, value]) => [
      key,
      isRecord(value) ? value.enabled : value,
    ]);
    Object.assign(layer, normalizeObjectKeys(Object.fromEntries(switches)));
  }
  delete layer["policy-ratchets-mode"];
  return layer;
}

function parseJsonLayer(
  raw: string | undefined,
  label: string,
  checkForbidden: boolean,
): Record<string, unknown> {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed === "{}") return {};
  const parsed = parseOptionsObject(trimmed, label);
  if (checkForbidden) {
    for (const key of Object.keys(parsed)) {
      if (FORBIDDEN_KEYS.has(camelToKebab(key))) {
        throw new Error(
          `Secret input "${key}" must be passed as a dedicated input, not via ${label}`,
        );
      }
    }
  }
  return normalizeObjectKeys(parsed);
}

function extractRepositoryLayer(
  doc: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(extractAutomationLayer(doc)).filter(([key]) => !CALLER_ONLY_OPTIONS.has(key)),
  );
}

function listRepositorySwitches(doc: Readonly<Record<string, unknown>> | undefined): string[] {
  return listUnexplainedSwitches(doc).filter(
    (setting) =>
      !CALLER_ONLY_OPTIONS.has(normalizeKey(setting.slice(setting.lastIndexOf(".") + 1))),
  );
}

interface ResolutionLayers {
  readonly options: Readonly<Record<string, unknown>>;
  readonly automation: Readonly<Record<string, unknown>>;
  readonly defaults: Readonly<Record<string, unknown>>;
}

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

function resolveStringOption(key: string, defaultValue: string, layers: ResolutionLayers): string {
  if (Object.hasOwn(layers.options, key)) {
    return coerceString(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceString(layers.automation[key], `automation.json "${key}"`);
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

function resolveMarkdownGlobs(layers: ResolutionLayers): {
  readonly markdownGlobs: string;
  readonly markdownExtraGlobs: string;
} {
  if (Object.hasOwn(layers.options, "markdown-globs")) {
    const globs = coerceGlobList(
      layers.options["markdown-globs"],
      " ",
      'options-json "markdown-globs"',
    );
    if (globs !== "") {
      return { markdownGlobs: globs, markdownExtraGlobs: "" };
    }
  }
  if (Object.hasOwn(layers.options, "markdown-extra-globs")) {
    const extra = coerceGlobList(
      layers.options["markdown-extra-globs"],
      " ",
      'options-json "markdown-extra-globs"',
    );
    return {
      markdownGlobs: extra === "" ? BASE_MARKDOWN_GLOB : `${BASE_MARKDOWN_GLOB} ${extra}`,
      markdownExtraGlobs: extra,
    };
  }
  if (Object.hasOwn(layers.automation, "markdown-globs")) {
    const globs = coerceGlobList(
      layers.automation["markdown-globs"],
      " ",
      'automation.json "markdown-globs"',
    );
    if (globs !== "") {
      return { markdownGlobs: globs, markdownExtraGlobs: "" };
    }
  }
  if (Object.hasOwn(layers.automation, "markdown-extra-globs")) {
    const extra = coerceGlobList(
      layers.automation["markdown-extra-globs"],
      " ",
      'automation.json "markdown-extra-globs"',
    );
    return {
      markdownGlobs: extra === "" ? BASE_MARKDOWN_GLOB : `${BASE_MARKDOWN_GLOB} ${extra}`,
      markdownExtraGlobs: extra,
    };
  }
  return { markdownGlobs: BASE_MARKDOWN_GLOB, markdownExtraGlobs: "" };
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
  const switchedOnByInput: ReadonlySet<string> = new Set([
    ...(isEnabledFlag(params.runManagedFilesGuard) ? ["managed-files-guard"] : []),
    ...(isEnabledFlag(params.runZizmor) ? ["zizmor"] : []),
  ]);
  const toggles: Record<string, string> = {};
  for (const key of CHECK_TOGGLE_KEYS) {
    const isOnByDefault = switchedOnByInput.has(key) || Boolean(layers.defaults[key]);
    toggles[key] = String(resolveBooleanOption(key, isOnByDefault, layers));
  }
  return toggles;
}

function resolveSettings(
  layers: ResolutionLayers,
  detectedChecks: ReadonlySet<string>,
  params: ResolveRunChecksParams,
): Settings {
  const settings = resolveToggles(layers, params);

  for (const key of OPTIONAL_REPO_CODE_CHECKS) {
    const resolved =
      Object.hasOwn(layers.options, key) || Object.hasOwn(layers.automation, key)
        ? resolveBooleanOption(key, false, layers)
        : detectedChecks.has(key);
    settings[key] = String(resolved);
  }

  for (const key of MODE_KEYS) {
    settings[key] = resolveModeOption(key, layers);
  }

  for (const [key, defaultValue] of Object.entries(STRING_DEFAULTS)) {
    if (key === "markdown-extra-globs") continue;
    if (key === "comment-lint-scope") {
      settings[key] = Object.hasOwn(layers.options, key)
        ? coerceCommentLintScope(layers.options[key], `options-json "${key}"`)
        : Object.hasOwn(layers.automation, key)
          ? coerceCommentLintScope(layers.automation[key], `automation.json "${key}"`)
          : defaultValue;
      continue;
    }
    if (key === "comment-lint-max-findings") {
      settings[key] = Object.hasOwn(layers.options, key)
        ? coerceCommentLintMaxFindings(layers.options[key], `options-json "${key}"`)
        : Object.hasOwn(layers.automation, key)
          ? coerceCommentLintMaxFindings(layers.automation[key], `automation.json "${key}"`)
          : defaultValue;
      continue;
    }
    settings[key] = resolveStringOption(key, defaultValue, layers);
  }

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

function deriveJobOutputs(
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

interface BaseSettings {
  readonly settings: Settings;
  readonly layer: Readonly<Record<string, unknown>>;
  readonly source: string;
  readonly warning: string;
}

type SettingsFromLayer = (layer: Readonly<Record<string, unknown>>) => Settings;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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

const REPAIR_ADVICE = `Fix: correct that file, in this change or another. If a check that this turns on, or whose exclusions it drops, then fails on code the repair does not touch, an organization owner merges the repair: ${BROKEN_CHECK_GUIDE}. Not a fix: deleting the file.`;

function resolveBaseSettings(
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

export function resolveRunChecks(params: ResolveRunChecksParams = {}): ResolvedRunChecks {
  const rootDir = path.resolve(params.rootDir ?? process.cwd());
  const options = parseJsonLayer(params.optionsJson, "options-json", true);
  const configPath =
    (Object.hasOwn(options, "config-path")
      ? coerceString(options["config-path"], 'options-json "config-path"')
      : (params.configPath ?? "")
    ).trim() || "automation.json";
  const detectedChecks = new Set<string>(
    OPTIONAL_REPO_CODE_CHECKS.filter((key) => detectOptionalRepoCodeCheck(rootDir, key)),
  );
  const checkDefaults = params.checkDefaults ?? readCheckDefaults();
  const defaults = extractAutomationLayer({ checks: checkDefaults });
  const settingsFrom: SettingsFromLayer = (automation) =>
    resolveSettings({ options, automation, defaults }, detectedChecks, params);

  const document = loadAutomationDocument(rootDir, configPath);
  const head = settingsFrom(extractRepositoryLayer(document));
  const baseRef = (params.baseRef ?? "").trim();
  const base =
    baseRef === ""
      ? undefined
      : resolveBaseSettings(rootDir, baseRef, configPath, settingsFrom, head);
  const mergedSettings = base ? strictestSettings(base.settings, head) : head;
  const settings = settingsForEvent(mergedSettings, params.eventName ?? "");
  const removedConfigs = findRemovedConfigs(rootDir, baseRef, settings, {
    ...base?.layer,
    ...options,
  });

  const executionMode = coerceExecutionMode(params.executionMode);
  const followsRunnerPolicy =
    (params.isPrivate ?? false) ||
    fs.existsSync(path.join(rootDir, RUNNER_POLICY_FILE)) ||
    (baseRef !== "" && isOnBaseBranch(rootDir, baseRef, RUNNER_POLICY_FILE));

  return {
    outputs: {
      "enforced-policies": followsRunnerPolicy ? "runner-policy" : "",
      "config-path": configPath,
      ...settings,
      ...deriveJobOutputs(settings, executionMode),
    },
    keptFromBase: settingsKeptFromBase(mergedSettings, head),
    baseSource: base?.source ?? "",
    baseWarning: base?.warning ?? "",
    removedConfigs,
    unexplainedSwitches: listRepositorySwitches(document),
    togglesWithoutDefault: togglesWithoutDefault(checkDefaults),
  };
}

export function resolveRunChecksOptions(
  params: ResolveRunChecksParams = {},
): Record<string, string> {
  return resolveRunChecks(params).outputs;
}

export function formatGithubOutput(outputs: Readonly<Record<string, string>>): string {
  const chunks: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (value.includes("\n") || value.includes("\r")) {
      let delimiter = "RUN_CHECKS_EOF";
      let suffix = 0;
      while (value.includes(delimiter)) {
        suffix += 1;
        delimiter = `RUN_CHECKS_EOF_${String(suffix)}`;
      }
      chunks.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
    } else {
      chunks.push(`${key}=${value}\n`);
    }
  }
  return chunks.join("");
}

function annotate(level: "notice" | "warning" | "error", text: string): void {
  process.stderr.write(
    `::${level}::resolve-run-checks-options: ${workflowCommands.escapeData(text)}\n`,
  );
}

function reportTogglesWithoutDefault(toggles: readonly string[]): void {
  if (toggles.length === 0) return;
  annotate(
    "warning",
    `check-defaults.json has no default for ${toggles.join(", ")}, so each is off unless a repository switches it on. Fix: if the check is new, add the key to components/check-defaults/check-defaults.json in melodic-software/standards and merge the standards sync; if the check was removed there, remove its support and its name in CHECK_TOGGLES of check-defaults.ts. Not a fix: editing the synced copy.`,
  );
}

function reportBaseSettings(resolved: ResolvedRunChecks): void {
  if (resolved.baseWarning !== "") annotate("warning", resolved.baseWarning);
  if (resolved.keptFromBase.length === 0) return;
  annotate(
    "notice",
    `this change loosens or replaces check settings from ${resolved.baseSource}. Until it merges, these apply: ${resolved.keptFromBase.join("; ")}. Fix: correct what those checks report. If you mean to change a setting, merge that edit on its own first, with any old exclusion kept beside the new one: ${SETTINGS_GUIDE}. Not a fix: setting the same options in the caller workflow. If a check itself is broken: ${BROKEN_CHECK_GUIDE}`,
  );
}

function reportRemovedConfigs(removedConfigs: readonly RemovedConfig[]): void {
  for (const { check, setting, file, input } of removedConfigs) {
    const removal = `${file} is on the base branch but not in this change`;
    if (input === undefined) {
      annotate(
        "notice",
        `${removal}, and no file that ${check} reads is left, so ${check} does not run.`,
      );
      continue;
    }
    annotate(
      "error",
      `${removal}, so ${check} would stop checking code that is still here, such as ${input}. Fix: restore ${file}, or update this branch if the base branch gained ${file} later. If the check must end, first merge a change that keeps ${file} and sets checks.runChecks.${setting} in automation.json to {"enabled": false, "reason": "<category>: <why>: <link to the evidence>"}, with a category from ${POLICY_DOC}; then remove ${file}. Not a fix: keeping ${file} under another name, or switching ${check} off in this change.`,
    );
    process.exitCode = 1;
  }
}

function reportUnexplainedSwitches(settings: readonly string[]): void {
  if (settings.length === 0) return;
  annotate("warning", describeUnexplainedSwitches(settings));
}

function main(): void {
  const resolved = resolveRunChecks({
    rootDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.CONFIG_PATH || "automation.json",
    optionsJson: process.env.OPTIONS_JSON || "{}",
    runManagedFilesGuard: process.env.RUN_MANAGED_FILES_GUARD || "false",
    runZizmor: process.env.RUN_ZIZMOR || "false",
    executionMode: process.env.EXECUTION_MODE || "split",
    baseRef: process.env.BASE_REF || "",
    isPrivate: process.env.IS_PRIVATE_REPOSITORY === "true",
    eventName: process.env.GITHUB_EVENT_NAME || "",
  });
  reportTogglesWithoutDefault(resolved.togglesWithoutDefault);
  reportBaseSettings(resolved);
  reportRemovedConfigs(resolved.removedConfigs);
  reportUnexplainedSwitches(resolved.unexplainedSwitches);
  const formatted = formatGithubOutput(resolved.outputs);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, formatted, "utf8");
  } else {
    process.stdout.write(formatted);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    annotate("error", messageOf(error));
    process.exitCode = 2;
  }
}
