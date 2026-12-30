import fs from "node:fs";
import path from "node:path";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/types";

import { parseOptionsObject } from "../../scripts/merge-action-options.mts";
import { CHECK_TOGGLES } from "./check-defaults.ts";
import { listEntries, MODES_BY_STRICTNESS } from "./strictest-settings.ts";
import { listUnexplainedSwitches } from "./unexplained-switches.ts";

export type CheckMode = (typeof MODES_BY_STRICTNESS)[number];
export type RunChecksExecutionMode = "single" | "split";

const VALID_EXECUTION_MODES = new Set<RunChecksExecutionMode>(["single", "split"]);
const VALID_MODES = new Set<CheckMode>(MODES_BY_STRICTNESS);
const FORBIDDEN_KEYS = new Set(["token", "github-token", "gh-token"]);
const VALID_COMMENT_LINT_SCOPES = new Set(["diff", "repo"]);

export const BASE_MARKDOWN_GLOB = "**/*.md";
export const DEFAULT_TYPOS_PATHS = ".";

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`);
}

export const CHECK_TOGGLE_KEYS: ReadonlySet<string> = new Set(CHECK_TOGGLES.map(camelToKebab));

export const MODE_KEYS = [
  "max-file-lines-mode",
  "policy-ratchets-mode",
  ...STATIC_ANALYSIS_TOOLS.map((tool) => `${tool}-mode` as const),
] as const;

export const STRING_DEFAULTS: Readonly<Record<string, string>> = {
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
  "workflow-policies": "enforcing",
  traceparent: "",
};

const TOOL_MAP_ALIASES: Readonly<Record<string, string>> = {
  "golangci-lint": "golangci",
  "markdownlint-cli2": "markdown",
  "include-plugins": "biome-include-plugins",
};

const CALLER_ONLY_OPTIONS: ReadonlySet<string> = new Set([
  "managed-files-guard",
  "managed-files-guard-standards-ref",
  "max-file-lines",
  "zizmor",
  "zizmor-fail-on-severity",
  "zizmor-paths",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

export function coerceExecutionMode(value: string | undefined): RunChecksExecutionMode {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") return "split";
  if (VALID_EXECUTION_MODES.has(trimmed as RunChecksExecutionMode)) {
    return trimmed as RunChecksExecutionMode;
  }
  throw new Error(`execution-mode must be single or split, got "${trimmed}"`);
}

export function coerceBoolean(value: unknown, label: string): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  throw new Error(`${label} must be a boolean`);
}

export function coerceMode(value: unknown, label: string): CheckMode {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (VALID_MODES.has(trimmed as CheckMode)) return trimmed as CheckMode;
  }
  throw new Error(`${label} must be auto, enforcing, or advisory`);
}

export function coerceString(value: unknown, label: string): string {
  if (typeof value === "string") return value;
  throw new Error(`${label} must be a string`);
}

export function coerceCommentLintScope(value: unknown, label: string): string {
  if (typeof value === "string" && VALID_COMMENT_LINT_SCOPES.has(value.trim())) {
    return value.trim();
  }
  throw new Error(`${label} must be diff or repo`);
}

export function coerceCommentLintMaxFindings(value: unknown, label: string): string {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || /^\d+$/u.test(trimmed)) return trimmed;
  }
  throw new Error(`${label} must be a non-negative integer or empty string`);
}

export function coerceGlobList(value: unknown, separator: string, label: string): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .join(separator);
  }
  throw new Error(`${label} must be a string or array of strings`);
}

export function coerceCommentExclusions(value: unknown, label: string): string {
  if (typeof value === "string") return value;
  const globs = coerceGlobList(value, "\n", label).split("\n");
  const spaced = globs.find((glob) => /\s/u.test(glob));
  if (spaced !== undefined) {
    throw new Error(
      `conventions.commentPolicy.exclude holds "${spaced}", a glob with a space, which the marker scan cannot read. Fix: name the files with a glob without a space, or rename the folder. Not a fix: "?" or "*" for the space where it also matches other files.`,
    );
  }
  return globs
    .filter((glob) => glob !== "")
    .map((glob) => (glob.startsWith(":(exclude") ? glob : `:(exclude,glob)${glob}`))
    .join(" ");
}

export function configCandidates(configPath: string): readonly string[] {
  return configPath === "automation.json"
    ? ["automation.json", ".github/automation.json"]
    : [configPath];
}

export function loadAutomationDocument(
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

function applyToolEntry(
  tool: string,
  entry: Readonly<Record<string, unknown>>,
  layer: Record<string, unknown>,
): void {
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
    if (isRecord(entry)) applyToolEntry(tool, entry, layer);
  }
}

export function extractAutomationLayer(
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

export function parseJsonLayer(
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

function commentPolicyExclude(doc: Readonly<Record<string, unknown>> | undefined): unknown {
  const policy = isRecord(doc?.conventions) ? doc.conventions.commentPolicy : undefined;
  return isRecord(policy) ? policy.exclude : undefined;
}

export function extractRepositoryLayer(
  doc: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const ownSettings = Object.entries(extractAutomationLayer(doc)).filter(
    ([key]) => !CALLER_ONLY_OPTIONS.has(key),
  );
  const layer: Record<string, unknown> = Object.fromEntries(ownSettings);
  const policyExclude = commentPolicyExclude(doc);
  if (policyExclude === undefined) return layer;
  const ownExclude = layer["comment-hygiene-exclude"];
  layer["comment-hygiene-exclude"] =
    Array.isArray(policyExclude) && typeof ownExclude === "string"
      ? [...policyExclude, ...listEntries(ownExclude)]
      : policyExclude;
  return layer;
}

export function listRepositorySwitches(
  doc: Readonly<Record<string, unknown>> | undefined,
): string[] {
  return listUnexplainedSwitches(doc).filter(
    (setting) =>
      !CALLER_ONLY_OPTIONS.has(normalizeKey(setting.slice(setting.lastIndexOf(".") + 1))),
  );
}
