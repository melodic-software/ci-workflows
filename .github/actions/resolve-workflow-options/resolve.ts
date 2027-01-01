import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import workflowCommands from "../../scripts/workflow-commands.cjs";

const SAFE_KEY_PATTERN = /^[a-z][a-z0-9-]*$/u;
const PROFILES_WITH_SHELL = new Set(["readonly-verify", "workspace-edit"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeKey(key: string): boolean {
  return SAFE_KEY_PATTERN.test(key) && !FORBIDDEN_KEYS.has(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function parseJson(trimmed: string, label: string): unknown {
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is not valid JSON: ${detail}`);
  }
}

function parseJsonObject(raw: string | undefined, label: string): Record<string, unknown> {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") {
    return {};
  }
  const parsed = parseJson(trimmed, label);
  if (!isPlainRecord(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

function stringifyOptionValue(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  return JSON.stringify(value);
}

function parseKeyList(raw: string | undefined, label: string): Set<string> | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") {
    return null;
  }
  const parsed = parseJson(trimmed, label);
  if (!Array.isArray(parsed) || !parsed.every((k) => typeof k === "string")) {
    throw new Error(`${label} must be a JSON array of strings`);
  }
  return new Set(parsed);
}

const MAX_CTX_DEPTH = 8;

function setOptionIfPresent(target: Record<string, unknown>, key: string, value: unknown): void {
  if (!isSafeKey(key)) {
    return;
  }
  if (stringifyOptionValue(value) === "") {
    if (!(key in target)) {
      target[key] = value;
    }
    return;
  }
  target[key] = value;
}

function flattenOptionsObject(
  rawOptions: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > MAX_CTX_DEPTH) {
    throw new Error("options-json ctx nesting exceeds maximum depth");
  }
  const flattened: Record<string, unknown> = Object.create(null);
  const nestedDefaults = rawOptions.defaults;
  if (isPlainRecord(nestedDefaults)) {
    for (const [key, value] of Object.entries(nestedDefaults)) {
      setOptionIfPresent(flattened, key, value);
    }
  }
  const nestedCtx = rawOptions.ctx;
  if (isPlainRecord(nestedCtx)) {
    for (const [key, value] of Object.entries(flattenOptionsObject(nestedCtx, depth + 1))) {
      setOptionIfPresent(flattened, key, value);
    }
  }
  for (const [key, value] of Object.entries(rawOptions)) {
    if (key === "ctx" || key === "defaults") {
      continue;
    }
    setOptionIfPresent(flattened, key, value);
  }
  return flattened;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : 1;
}

export interface ResolveWorkflowOptionsInput {
  readonly inputsJson?: string | undefined;
  readonly optionsJson?: string | undefined;
  readonly defaultsJson?: string | undefined;
  readonly strictKeysJson?: string | undefined;
  readonly topLevelOnlyKeysJson?: string | undefined;
}

type Options = Record<string, unknown>;

function rejectKeys(keys: string[], reason: string): void {
  if (keys.length > 0) {
    throw new Error(`${reason}: ${keys.sort(compareKeys).join(", ")}`);
  }
}

function checkOptionKeys(
  options: Options,
  writtenKeys: string[],
  input: ResolveWorkflowOptionsInput,
): void {
  const allowedKeys = parseKeyList(input.strictKeysJson, "strict-keys");
  const topLevelOnlyKeys = parseKeyList(input.topLevelOnlyKeysJson, "top-level-only-keys");
  const keys = Object.keys(options);
  rejectKeys(
    keys.filter((key) => topLevelOnlyKeys?.has(key) && stringifyOptionValue(options[key]) !== ""),
    "options-json key(s) must be passed as top-level workflow inputs (used in concurrency.group)",
  );
  if (allowedKeys === null) return;
  const unsupported = [...new Set([...keys, ...writtenKeys])].filter(
    (key) => !allowedKeys.has(key),
  );
  if (unsupported.length > 0) {
    throw new Error(
      `options-json contains unsupported key(s): ${unsupported.sort(compareKeys).join(", ")}. Supported keys: ${[...allowedKeys].sort(compareKeys).join(", ")}`,
    );
  }
}

function readOption(source: Options, key: string): string {
  return Object.hasOwn(source, key) ? stringifyOptionValue(source[key]) : "";
}

function resolveOption(
  key: string,
  { inputs, defaults, options }: Record<"inputs" | "defaults" | "options", Options>,
): string {
  const input = readOption(inputs, key);
  const fallback = readOption(defaults, key);
  if (input !== "" && input !== fallback) return input;
  return readOption(options, key) || input || fallback;
}

function hasShell(resolved: Readonly<Record<string, string>>): boolean {
  const profile = resolved["tool-profile"];
  if (profile) return PROFILES_WITH_SHELL.has(profile);
  if (/^\s*(?:Bash|shell)\s*$/imu.test(resolved["disallowed-tools"] ?? "")) return false;
  return /\bBash\b|^\s*shell\s*$/imu.test(
    `${resolved.tools ?? ""}\n${resolved["allowed-tools"] ?? ""}`,
  );
}

export function resolveWorkflowOptions(input: ResolveWorkflowOptionsInput): Record<string, string> {
  const inputs = parseJsonObject(input.inputsJson, "inputs-json");
  const legacyOptions = inputs["options-json"];
  const optionsJson = input.optionsJson ?? "";
  const usesLegacyOptions = optionsJson.trim() === "" && typeof legacyOptions === "string";
  const parsedOptions = parseJsonObject(
    usesLegacyOptions ? legacyOptions : optionsJson,
    "options-json",
  );
  const options = flattenOptionsObject(parsedOptions);
  const defaults = parseJsonObject(input.defaultsJson, "defaults-json");
  checkOptionKeys(options, Object.keys(parsedOptions), input);

  const sources = { inputs, defaults, options };
  const keys = new Set(Object.values(sources).flatMap((source) => Object.keys(source)));
  const resolved: Record<string, string> = {};
  for (const key of [...keys].sort(compareKeys)) {
    if (key !== "options-json" && isSafeKey(key)) {
      resolved[key] = resolveOption(key, sources);
    }
  }
  if (hasShell(resolved)) resolved["has-shell"] = "true";
  return resolved;
}

export function formatGithubOutputs(resolved: Record<string, string>): string {
  const nonce = crypto.randomBytes(8).toString("hex");
  const lines: string[] = [];
  const entries: readonly [string, string][] = [
    ...Object.entries(resolved),
    ["resolved-json", JSON.stringify(resolved)],
  ];
  for (const [key, value] of entries) {
    if (value.includes("\n") || value.includes("\r")) {
      const delimiter = `__RWO_${nonce}__`;
      lines.push(`${key}<<${delimiter}\n${value}\n${delimiter}`);
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const resolved = resolveWorkflowOptions({
    inputsJson: env.RWO_INPUTS_JSON,
    optionsJson: env.RWO_OPTIONS_JSON,
    defaultsJson: env.RWO_DEFAULTS_JSON,
    strictKeysJson: env.RWO_STRICT_KEYS,
    topLevelOnlyKeysJson: env.RWO_TOP_LEVEL_ONLY_KEYS,
  });
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, formatGithubOutputs(resolved), "utf8");
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::${workflowCommands.escapeData(message)}\n`);
    process.exitCode = 1;
  }
}
