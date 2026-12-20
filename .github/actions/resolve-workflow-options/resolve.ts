import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SAFE_KEY_PATTERN = /^[a-z][a-z0-9-]*$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function parseJsonObject(
  raw: string | undefined,
  label: string,
): Record<string, unknown> {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is not valid JSON: ${detail}`);
  }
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

function parseKeyList(
  raw: string | undefined,
  label: string,
): Set<string> | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is not valid JSON: ${detail}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((k) => typeof k === "string")) {
    throw new Error(`${label} must be a JSON array of strings`);
  }
  return new Set(parsed);
}

const MAX_CTX_DEPTH = 8;

function setOptionIfPresent(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (!SAFE_KEY_PATTERN.test(key) || FORBIDDEN_KEYS.has(key)) {
    return;
  }
  if (
    value === undefined ||
    value === null ||
    stringifyOptionValue(value) === ""
  ) {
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
    for (const [key, value] of Object.entries(
      flattenOptionsObject(nestedCtx, depth + 1),
    )) {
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

export interface ResolveWorkflowOptionsInput {
  readonly inputsJson?: string | undefined;
  readonly optionsJson?: string | undefined;
  readonly defaultsJson?: string | undefined;
  readonly strictKeysJson?: string | undefined;
  readonly topLevelOnlyKeysJson?: string | undefined;
}

export function resolveWorkflowOptions(
  input: ResolveWorkflowOptionsInput,
): Record<string, string> {
  const legacyInputs = parseJsonObject(input.inputsJson, "inputs-json");
  const rawOptionsField =
    (input.optionsJson ?? "").trim() !== ""
      ? input.optionsJson
      : typeof legacyInputs["options-json"] === "string"
        ? legacyInputs["options-json"]
        : "";
  const parsedOptions = parseJsonObject(rawOptionsField, "options-json");
  const effectiveOptions = flattenOptionsObject(parsedOptions);
  const defaults = parseJsonObject(input.defaultsJson, "defaults-json");
  const allowedKeys = parseKeyList(input.strictKeysJson, "strict-keys");
  const topLevelOnlyKeys = parseKeyList(
    input.topLevelOnlyKeysJson,
    "top-level-only-keys",
  );

  if (topLevelOnlyKeys !== null) {
    const forbiddenOverrides = Object.keys(effectiveOptions).filter(
      (key) =>
        topLevelOnlyKeys.has(key) &&
        effectiveOptions[key] !== undefined &&
        effectiveOptions[key] !== null &&
        stringifyOptionValue(effectiveOptions[key]) !== "",
    );
    if (forbiddenOverrides.length > 0) {
      throw new Error(
        `options-json key(s) must be passed as top-level workflow inputs (used in concurrency.group): ${forbiddenOverrides.sort().join(", ")}`,
      );
    }
  }

  if (allowedKeys !== null) {
    const unknownKeys = Object.keys(effectiveOptions).filter(
      (key) => !allowedKeys.has(key),
    );
    if (unknownKeys.length > 0) {
      throw new Error(
        `options-json contains unsupported key(s): ${unknownKeys.sort().join(", ")}`,
      );
    }
  }

  const candidateKeys = new Set<string>();
  for (const source of [legacyInputs, defaults, effectiveOptions]) {
    for (const key of Object.keys(source)) {
      if (
        key !== "options-json" &&
        SAFE_KEY_PATTERN.test(key) &&
        !FORBIDDEN_KEYS.has(key)
      ) {
        candidateKeys.add(key);
      }
    }
  }

  const resolved: Record<string, string> = {};
  for (const key of [...candidateKeys].sort()) {
    const rawLegacy = Object.hasOwn(legacyInputs, key)
      ? stringifyOptionValue(legacyInputs[key])
      : "";
    const defaultVal = Object.hasOwn(defaults, key)
      ? stringifyOptionValue(defaults[key])
      : "";
    const hasOption =
      Object.hasOwn(effectiveOptions, key) &&
      effectiveOptions[key] !== undefined &&
      effectiveOptions[key] !== null &&
      stringifyOptionValue(effectiveOptions[key]) !== "";
    const optionVal = hasOption
      ? stringifyOptionValue(effectiveOptions[key])
      : "";
    const legacyExplicit = rawLegacy !== "" && rawLegacy !== defaultVal;

    if (legacyExplicit) {
      resolved[key] = rawLegacy;
    } else if (hasOption) {
      resolved[key] = optionVal;
    } else if (rawLegacy !== "") {
      resolved[key] = rawLegacy;
    } else {
      resolved[key] = defaultVal;
    }
  }

  if (!resolved["tools-to-install"] && resolved["check-tools"]) {
    resolved["tools-to-install"] = resolved["check-tools"];
  }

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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
