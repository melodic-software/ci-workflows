import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { Rejection, ResolvedAutomationConfig, SetupConfig } from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  readOptionalBoolean,
  rejectFound,
  rejectUnknownKeys,
} from "./validators.ts";

export const PRE_SANDBOX_COMMAND_MAX_LENGTH = 200;

export const PRE_SANDBOX_COMMAND_PATTERN =
  /^(?!.*\.\.)(?:(?:bash|sh|node) (?:\.\/)?|\.\/)[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*(?: (?:--?[A-Za-z0-9][A-Za-z0-9._=-]*|[A-Za-z0-9_][A-Za-z0-9._:@=-]*))*$/u;

/** Name of the folder in RUNNER_TEMP that keeps what the setup installs for the agent. */
export const AGENT_SETUP_DIR = "agent-setup";

export const PRE_SANDBOX_ALLOWED_STAGES: ReadonlySet<string> = new Set([
  "ad-hoc",
  "ad-hoc-draft",
  "work-implementation",
]);

export const PRE_SANDBOX_SETUP_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "CI",
  "TERM",
  "NODE_PATH",
  "PLAYWRIGHT_BROWSERS_PATH",
]);

const SETUP_KEYS: ReadonlySet<string> = new Set([
  "preSandboxCommand",
  "installPlaywright",
] satisfies (keyof SetupConfig)[]);

const LAUNCHERS = new Set(["bash", "sh", "node"]);

export interface ParsedPreSandboxCommand {
  readonly launcher: "bash" | "sh" | "node" | null;
  readonly scriptRelPath: string;
  readonly args: readonly string[];
}

export function parsePreSandboxCommand(raw: string): ParsedPreSandboxCommand | null {
  if (
    raw.length === 0 ||
    raw.length > PRE_SANDBOX_COMMAND_MAX_LENGTH ||
    !PRE_SANDBOX_COMMAND_PATTERN.test(raw)
  ) {
    return null;
  }
  const tokens = raw.split(" ");
  const first = tokens[0] ?? "";
  if (LAUNCHERS.has(first)) {
    const rawScript = tokens[1] ?? "";
    const scriptRelPath = rawScript.startsWith("./") ? rawScript.slice(2) : rawScript;
    return Object.freeze({
      launcher: first as "bash" | "sh" | "node",
      scriptRelPath,
      args: Object.freeze(tokens.slice(2)),
    });
  }
  const scriptRelPath = first.startsWith("./") ? first.slice(2) : first;
  return Object.freeze({ launcher: null, scriptRelPath, args: Object.freeze(tokens.slice(1)) });
}

export function buildPreSandboxSetupEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
  const allowed = new Set(PRE_SANDBOX_SETUP_ENV_ALLOWLIST);
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (allowed.has(key) && value !== undefined) {
      env[key] = value;
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  return Object.freeze(env);
}

function readPreSandboxCommand(value: unknown, rejections: Rejection[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && parsePreSandboxCommand(value) !== null) {
    return value;
  }
  return rejectFound(
    value,
    "setup.preSandboxCommand",
    {
      expected: `a repo-local command of at most ${String(PRE_SANDBOX_COMMAND_MAX_LENGTH)} characters invoking a tracked script via bash, sh, node, or ./ without shell operators or path traversal`,
      fix: 'use a single repo-local script command such as "bash public-parts" or "./scripts/bootstrap.sh"',
      notAFix: DEFAULT_THEN_APPLIES,
      code: "invalid-string",
    },
    rejections,
  );
}

export function parseSetupConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["setup"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.setup;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "setup", "setup", rejections)) return defaults;
  rejectUnknownKeys(raw, SETUP_KEYS, "setup", rejections, "setup property");
  const preSandboxCommand = readPreSandboxCommand(raw.preSandboxCommand, rejections);
  const installPlaywright =
    readOptionalBoolean(raw, "installPlaywright", "setup", rejections) ??
    defaults.installPlaywright;
  return { ...(preSandboxCommand === undefined ? {} : { preSandboxCommand }), installPlaywright };
}
