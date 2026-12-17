import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { parseOptionsObject } from "../../scripts/merge-action-options.mts";

export type CheckMode = "auto" | "enforcing" | "advisory";

export interface ResolveRunChecksParams {
  readonly rootDir?: string;
  readonly configPath?: string;
  readonly optionsJson?: string;
  readonly legacyInputsJson?: string;
}

const VALID_MODES = new Set<CheckMode>(["auto", "enforcing", "advisory"]);
const FORBIDDEN_KEYS = new Set(["token", "github-token", "gh-token"]);
const BASE_MARKDOWN_GLOB = "**/*.md";

const STATIC_ANALYSIS_TOOLS = [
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
] as const;

export const STANDARDS_READING_CHECKS = [
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "yamlfmt",
  "lychee-offline",
  "max-file-lines",
  "biome",
  "ruff",
  "golangci",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
] as const;

const BOOLEAN_DEFAULTS: Readonly<Record<string, boolean>> = {
  "comment-lint": true,
  typos: true,
  gitleaks: true,
  editorconfig: true,
  markdown: true,
  shellcheck: true,
  actionlint: true,
  yamlfmt: false,
  "exec-bit": true,
  "machine-specific-paths": true,
  "eol-renormalize": true,
  "comment-hygiene": true,
  "lychee-offline": true,
  "check-jsonschema": false,
  "max-file-lines": true,
  "max-file-lines-strict-ratchet": false,
  "policy-ratchets": true,
  "osv-scanner": true,
  biome: true,
  "biome-include-plugins": true,
  ruff: true,
  golangci: true,
  knip: true,
  vulture: true,
  "ast-grep": true,
  ty: true,
  hadolint: true,
  yamllint: true,
  tombi: true,
};

const MODE_KEYS = [
  "max-file-lines-mode",
  "policy-ratchets-mode",
  "osv-scanner-mode",
  "biome-mode",
  "ruff-mode",
  "golangci-mode",
  "knip-mode",
  "vulture-mode",
  "ast-grep-mode",
  "ty-mode",
  "hadolint-mode",
  "yamllint-mode",
  "tombi-mode",
] as const;

const STRING_DEFAULTS: Readonly<Record<string, string>> = {
  "markdown-extra-globs": "",
  "shell-extra-exclude-codes": "",
  "machine-specific-paths-exclude": "",
  "comment-hygiene-exclude": "",
  "lychee-offline-exclude": "",
  "check-jsonschema-files": "",
  "check-jsonschema-builtin-schema": "",
};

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

function normalizeKey(rawKey: string): string {
  const kebab = camelToKebab(rawKey);
  const aliased = TOOL_MAP_ALIASES[kebab] ?? kebab;
  if (aliased.endsWith("-enabled")) {
    const base = aliased.slice(0, -"-enabled".length);
    if (
      (STATIC_ANALYSIS_TOOLS as readonly string[]).includes(base) ||
      Object.hasOwn(BOOLEAN_DEFAULTS, base)
    ) {
      return base;
    }
  }
  return aliased;
}

function normalizeObjectKeys(
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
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

function coerceGlobList(
  value: unknown,
  separator: string,
  label: string,
): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .join(separator);
  }
  throw new Error(`${label} must be a string or array of strings`);
}

function loadAutomationDocument(
  rootDir: string,
  configPath: string,
): Record<string, unknown> | undefined {
  const trimmed = configPath.trim();
  const candidates =
    trimmed === "" || trimmed === "automation.json"
      ? ["automation.json", ".github/automation.json"]
      : [trimmed];
  for (const candidate of candidates) {
    const abs = path.resolve(rootDir, candidate);
    if (!fs.existsSync(abs)) continue;
    const rawText = fs.readFileSync(abs, "utf8");
    return parseOptionsObject(rawText, candidate);
  }
  return undefined;
}

function applyAutomationTools(
  checks: Readonly<Record<string, unknown>>,
  layer: Record<string, unknown>,
): void {
  const tools = checks.tools;
  if (Array.isArray(tools)) {
    if (tools.includes("yamlfmt")) {
      layer.yamlfmt = true;
    }
    return;
  }
  if (!isRecord(tools)) return;
  for (const [rawKey, flag] of Object.entries(tools)) {
    if (typeof flag !== "boolean") continue;
    layer[normalizeKey(rawKey)] = flag;
  }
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
    if (
      typeof entry.mode === "string" &&
      VALID_MODES.has(entry.mode as CheckMode)
    ) {
      layer[`${key}-mode`] = entry.mode;
    }
    if (key === "biome" && typeof entry.includePlugins === "boolean") {
      layer["biome-include-plugins"] = entry.includePlugins;
    }
  }
}

function extractAutomationLayer(
  doc: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!doc) return {};
  const checks = doc.checks;
  if (!isRecord(checks)) return {};
  const layer: Record<string, unknown> = {};
  applyAutomationTools(checks, layer);
  if (
    isRecord(checks.ratchets) &&
    typeof checks.ratchets.mode === "string" &&
    VALID_MODES.has(checks.ratchets.mode as CheckMode)
  ) {
    layer["policy-ratchets-mode"] = checks.ratchets.mode;
  }
  applyAutomationStaticAnalysis(checks, layer);
  if (isRecord(checks.runChecks)) {
    Object.assign(layer, normalizeObjectKeys(checks.runChecks));
  }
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

interface ResolutionLayers {
  readonly legacy: Readonly<Record<string, unknown>>;
  readonly options: Readonly<Record<string, unknown>>;
  readonly automation: Readonly<Record<string, unknown>>;
}

function resolveBooleanOption(
  key: string,
  defaultValue: boolean,
  layers: ResolutionLayers,
): boolean {
  if (Object.hasOwn(layers.legacy, key)) {
    const legacyVal = coerceBoolean(
      layers.legacy[key],
      `legacy input "${key}"`,
    );
    if (legacyVal !== defaultValue) return legacyVal;
  }
  if (Object.hasOwn(layers.options, key)) {
    return coerceBoolean(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceBoolean(layers.automation[key], `automation.json "${key}"`);
  }
  return defaultValue;
}

function resolveModeOption(key: string, layers: ResolutionLayers): CheckMode {
  if (Object.hasOwn(layers.legacy, key)) {
    const raw = coerceString(
      layers.legacy[key],
      `legacy input "${key}"`,
    ).trim();
    if (raw !== "" && raw !== "auto") {
      return coerceMode(raw, `legacy input "${key}"`);
    }
  }
  if (Object.hasOwn(layers.options, key)) {
    return coerceMode(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceMode(layers.automation[key], `automation.json "${key}"`);
  }
  return "auto";
}

function resolveStringOption(
  key: string,
  defaultValue: string,
  layers: ResolutionLayers,
): string {
  if (Object.hasOwn(layers.legacy, key)) {
    const legacyVal = coerceString(layers.legacy[key], `legacy input "${key}"`);
    if (legacyVal !== defaultValue) return legacyVal;
  }
  if (Object.hasOwn(layers.options, key)) {
    return coerceString(layers.options[key], `options-json "${key}"`);
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceString(layers.automation[key], `automation.json "${key}"`);
  }
  return defaultValue;
}

function resolveGlobOption(
  key: string,
  separator: string,
  layers: ResolutionLayers,
): string {
  if (Object.hasOwn(layers.legacy, key)) {
    const legacyVal = coerceGlobList(
      layers.legacy[key],
      separator,
      `legacy input "${key}"`,
    );
    if (legacyVal !== "") return legacyVal;
  }
  if (Object.hasOwn(layers.options, key)) {
    return coerceGlobList(
      layers.options[key],
      separator,
      `options-json "${key}"`,
    );
  }
  if (Object.hasOwn(layers.automation, key)) {
    return coerceGlobList(
      layers.automation[key],
      separator,
      `automation.json "${key}"`,
    );
  }
  return "";
}

function resolveMarkdownGlobs(layers: ResolutionLayers): {
  readonly markdownGlobs: string;
  readonly markdownExtraGlobs: string;
} {
  const legacyExtra = Object.hasOwn(layers.legacy, "markdown-extra-globs")
    ? coerceGlobList(
        layers.legacy["markdown-extra-globs"],
        " ",
        'legacy input "markdown-extra-globs"',
      )
    : "";
  if (legacyExtra !== "") {
    return {
      markdownGlobs: `${BASE_MARKDOWN_GLOB} ${legacyExtra}`,
      markdownExtraGlobs: legacyExtra,
    };
  }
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
      markdownGlobs:
        extra === "" ? BASE_MARKDOWN_GLOB : `${BASE_MARKDOWN_GLOB} ${extra}`,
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
      markdownGlobs:
        extra === "" ? BASE_MARKDOWN_GLOB : `${BASE_MARKDOWN_GLOB} ${extra}`,
      markdownExtraGlobs: extra,
    };
  }
  return { markdownGlobs: BASE_MARKDOWN_GLOB, markdownExtraGlobs: "" };
}

function buildStaticAnalysisOptionsJson(
  booleans: Readonly<Record<string, boolean>>,
  modes: Readonly<Record<string, CheckMode>>,
): string {
  const payload: Record<string, string> = {
    "biome-include-plugins": booleans["biome-include-plugins"]
      ? "true"
      : "false",
  };
  for (const tool of STATIC_ANALYSIS_TOOLS) {
    payload[`${tool}-enabled`] = booleans[tool] ? "true" : "false";
    payload[`${tool}-mode`] = modes[`${tool}-mode`] ?? "auto";
  }
  return JSON.stringify(payload);
}

export function resolveRunChecksOptions(
  params: ResolveRunChecksParams = {},
): Record<string, string> {
  const rootDir = path.resolve(params.rootDir ?? process.cwd());
  const doc = loadAutomationDocument(
    rootDir,
    params.configPath ?? "automation.json",
  );
  const layers: ResolutionLayers = {
    legacy: parseJsonLayer(
      params.legacyInputsJson,
      "legacy-inputs-json",
      false,
    ),
    options: parseJsonLayer(params.optionsJson, "options-json", true),
    automation: extractAutomationLayer(doc),
  };

  const booleans: Record<string, boolean> = {};
  const outputs: Record<string, string> = {};

  for (const [key, defaultValue] of Object.entries(BOOLEAN_DEFAULTS)) {
    const resolved = resolveBooleanOption(key, defaultValue, layers);
    booleans[key] = resolved;
    outputs[key] = resolved ? "true" : "false";
  }

  const modes: Record<string, CheckMode> = {};
  for (const key of MODE_KEYS) {
    const resolved = resolveModeOption(key, layers);
    modes[key] = resolved;
    outputs[key] = resolved;
  }

  for (const [key, defaultValue] of Object.entries(STRING_DEFAULTS)) {
    if (key === "markdown-extra-globs") continue;
    outputs[key] = resolveStringOption(key, defaultValue, layers);
  }

  const { markdownGlobs, markdownExtraGlobs } = resolveMarkdownGlobs(layers);
  outputs["markdown-globs"] = markdownGlobs;
  outputs["markdown-extra-globs"] = markdownExtraGlobs;
  outputs["shell-globs"] = resolveGlobOption("shell-globs", "\n", layers);

  const needsStandards = STANDARDS_READING_CHECKS.some((key) => booleans[key]);
  outputs["needs-standards"] = needsStandards ? "true" : "false";
  outputs["static-analysis-options-json"] = buildStaticAnalysisOptionsJson(
    booleans,
    modes,
  );

  return outputs;
}

export function formatGithubOutput(
  outputs: Readonly<Record<string, string>>,
): string {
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

function main(): void {
  const outputs = resolveRunChecksOptions({
    rootDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.CONFIG_PATH || "automation.json",
    optionsJson: process.env.OPTIONS_JSON || "{}",
    legacyInputsJson: process.env.LEGACY_INPUTS_JSON || "{}",
  });
  const formatted = formatGithubOutput(outputs);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, formatted, "utf8");
  } else {
    process.stdout.write(formatted);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::resolve-run-checks-options: ${message}\n`);
    process.exitCode = 2;
  }
}
