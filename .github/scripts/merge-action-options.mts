import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface ActionOptionSpec {
  readonly key: string;
  readonly envVar: string;
  readonly defaultValue?: string;
  readonly defaultEnvVar?: string;
}

export interface LoadOptionsOverlayParams {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly optionsJsonEnvVar?: string;
  readonly payloadFileEnvVar?: string;
  readonly forbiddenKeys?: readonly string[];
}

export interface MergeActionOptionsParams extends LoadOptionsOverlayParams {
  readonly specs: readonly ActionOptionSpec[];
  readonly fallbackOptions?: Readonly<Record<string, unknown>>;
}

const VALID_ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/u;

export function parseOptionsObject(raw: string, sourceLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${sourceLabel} must be valid JSON: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${sourceLabel} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function stringifyOptionValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`option numeric value must be finite (got ${value})`);
    }
    return String(value);
  }
  return JSON.stringify(value);
}

function assertNoForbiddenKeys(
  obj: Readonly<Record<string, unknown>>,
  forbidden: ReadonlySet<string>,
  sourceLabel: string,
): void {
  for (const key of Object.keys(obj)) {
    if (forbidden.has(key)) {
      throw new Error(
        `Secret input "${key}" must be passed as a dedicated input, not via ${sourceLabel}`,
      );
    }
  }
}

export function loadOptionsOverlay(params: LoadOptionsOverlayParams): Record<string, unknown> {
  const optionsEnvVar = params.optionsJsonEnvVar ?? "OPTIONS_JSON";
  const payloadEnvVar = params.payloadFileEnvVar ?? "OPTIONS_PAYLOAD_FILE";
  const forbidden = new Set(params.forbiddenKeys ?? []);

  const payloadPath = (params.env[payloadEnvVar] ?? "").trim();
  const rawOptions = (params.env[optionsEnvVar] ?? "").trim();

  let payloadObj: Record<string, unknown> = {};
  if (payloadPath !== "") {
    let rawPayload: string;
    try {
      rawPayload = fs.readFileSync(payloadPath, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`payload-file "${payloadPath}" could not be read: ${message}`);
    }
    payloadObj = parseOptionsObject(rawPayload, "payload-file");
    assertNoForbiddenKeys(payloadObj, forbidden, "payload-file");
  }

  let optionsObj: Record<string, unknown> = {};
  if (rawOptions !== "" && rawOptions !== "{}") {
    optionsObj = parseOptionsObject(rawOptions, "options-json");
    assertNoForbiddenKeys(optionsObj, forbidden, "options-json");
  }

  return { ...payloadObj, ...optionsObj };
}

export function mergeActionOptions(
  params: MergeActionOptionsParams,
): Record<string, string | undefined> {
  const sources = [loadOptionsOverlay(params), params.fallbackOptions ?? {}];
  const merged: Record<string, string | undefined> = { ...params.env };

  for (const spec of params.specs) {
    const legacy = params.env[spec.envVar] ?? "";
    const effectiveDefault =
      spec.defaultEnvVar !== undefined && params.env[spec.defaultEnvVar] !== undefined
        ? (params.env[spec.defaultEnvVar] ?? "")
        : (spec.defaultValue ?? "");
    const hasExplicitLegacy = legacy !== "" && legacy !== effectiveDefault;
    if (hasExplicitLegacy) {
      continue;
    }

    const source = sources.find(
      (options) =>
        Object.hasOwn(options, spec.key) &&
        options[spec.key] !== undefined &&
        options[spec.key] !== null,
    );
    if (source) {
      merged[spec.envVar] = stringifyOptionValue(source[spec.key]);
    }
  }

  return merged;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function formatShellExports(assignments: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(assignments)) {
    if (!VALID_ENV_VAR_RE.test(name)) {
      throw new Error(`Invalid environment variable name: ${name}`);
    }
    lines.push(`${name}=${shellQuote(value)}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function parseMapArg(raw: string): ActionOptionSpec {
  const firstEq = raw.indexOf("=");
  if (firstEq <= 0) {
    throw new Error(`Invalid --map specification "${raw}"`);
  }
  const key = raw.slice(0, firstEq);
  const rest = raw.slice(firstEq + 1);
  const secondEq = rest.indexOf("=");
  const envVar = secondEq === -1 ? rest : rest.slice(0, secondEq);
  const defaultValue = secondEq === -1 ? "" : rest.slice(secondEq + 1);
  if (!VALID_ENV_VAR_RE.test(envVar)) {
    throw new Error(`Invalid target env var in --map "${raw}"`);
  }
  return { key, envVar, defaultValue };
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

interface MergeCliOptions {
  readonly specs: ActionOptionSpec[];
  readonly forbiddenKeys: string[];
  optionsJsonEnvVar: string;
  payloadFileEnvVar: string;
}

function parseMergeArgs(argv: readonly string[]): MergeCliOptions {
  const options: MergeCliOptions = {
    specs: [],
    forbiddenKeys: [],
    optionsJsonEnvVar: "OPTIONS_JSON",
    payloadFileEnvVar: "OPTIONS_PAYLOAD_FILE",
  };
  const readers = new Map<string, (value: string) => void>([
    ["--map", (value) => options.specs.push(parseMapArg(value))],
    [
      "--forbid",
      (value) => {
        const keys = value.split(",").map((key) => key.trim());
        options.forbiddenKeys.push(...keys.filter((key) => key !== ""));
      },
    ],
    [
      "--options-env",
      (value) => {
        options.optionsJsonEnvVar = value;
      },
    ],
    [
      "--payload-env",
      (value) => {
        options.payloadFileEnvVar = value;
      },
    ],
  ]);
  let shellMode = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const read = readers.get(arg);
    if (arg === "--shell") {
      shellMode = true;
    } else if (read === undefined) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      read(requireValue(arg, argv[++i]));
    }
  }
  if (!shellMode) {
    throw new Error("Expected --shell output mode");
  }
  return options;
}

export function runMergeCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const options = parseMergeArgs(argv);
  const merged = mergeActionOptions({ env, ...options });
  const assignments: Record<string, string> = {};
  for (const { envVar } of options.specs) {
    const value = merged[envVar];
    if (value !== undefined && value !== env[envVar]) assignments[envVar] = value;
  }
  return formatShellExports(assignments);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const out = runMergeCli(process.argv.slice(2), process.env);
    if (out !== "") process.stdout.write(out);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::merge-action-options: ${message}\n`);
    process.exitCode = 2;
  }
}
