import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import {
  ALLOWED_EXTRA_ENV_KEYS,
  MAX_EXTRA_ENV_ENTRIES,
  MAX_EXTRA_ENV_VALUE_BYTES,
  SAFE_BASE_ENV_KEYS,
  SAFE_EXTRA_ENV_KEY_PATTERN,
  STRICT_ISOLATION_STRIPPED_BASE_ENV_KEYS,
} from "../constants.ts";
import { assertSafeSyncOutPath, writeIsolatedOutputFile } from "../security.ts";

export const MISSING_COMMAND_VARIABLES: Readonly<Record<string, string>> = Object.freeze({
  npm_config_yes: "false",
});

export interface IsolatedHomeLayout {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly xdgDataHome: string;
  readonly createdFiles: readonly string[];
  writeFile(relativePath: string, content: string): string;
  cleanup(): void;
}

export function harnessTempBase(): string | undefined {
  const runnerTemp = (process.env.RUNNER_TEMP ?? "").trim();
  return process.env.GITHUB_ACTIONS === "true" && runnerTemp !== "" ? runnerTemp : undefined;
}

export function assertSafeExtraEnv(extraEnv: Readonly<Record<string, string>> | undefined): void {
  if (extraEnv === undefined) return;
  const entries = Object.entries(extraEnv);
  if (entries.length > MAX_EXTRA_ENV_ENTRIES) {
    throw new SecurityGuardError(
      "EXTRA_ENV_LIMIT_EXCEEDED",
      `extraEnv exceeds maximum ${MAX_EXTRA_ENV_ENTRIES} entries (got ${entries.length})`,
    );
  }
  for (const [rawKey, value] of entries) {
    if (!SAFE_EXTRA_ENV_KEY_PATTERN.test(rawKey) || !ALLOWED_EXTRA_ENV_KEYS.has(rawKey)) {
      throw new SecurityGuardError(
        "FORBIDDEN_EXTRA_ENV_KEY",
        `extraEnv key ${JSON.stringify(rawKey)} is not in the isolated execution allowlist`,
      );
    }
    if (typeof value !== "string" || value.includes("\0")) {
      throw new SecurityGuardError(
        "FORBIDDEN_EXTRA_ENV_VALUE",
        `extraEnv value for "${rawKey}" must be a string without null bytes`,
      );
    }
    if (Buffer.byteLength(value, "utf8") > MAX_EXTRA_ENV_VALUE_BYTES) {
      throw new SecurityGuardError(
        "FORBIDDEN_EXTRA_ENV_VALUE",
        `extraEnv value for "${rawKey}" exceeds maximum ${MAX_EXTRA_ENV_VALUE_BYTES} bytes`,
      );
    }
  }
}

function shareGhExtensions(dataHomes: readonly string[]): void {
  const toolsDir = (process.env.AUTOMATION_CHECK_TOOLS_DIR ?? "").trim();
  const extensions = path.join(toolsDir, "share", "gh", "extensions");
  if (!path.isAbsolute(toolsDir) || !fs.existsSync(extensions)) return;
  for (const dataHome of dataHomes) {
    const ghData = path.join(dataHome, "gh");
    fs.mkdirSync(ghData, { recursive: true, mode: 0o700 });
    fs.symlinkSync(extensions, path.join(ghData, "extensions"), "dir");
  }
}

function allowRemoval(dir: string): void {
  try {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) allowRemoval(path.join(dir, entry.name));
    }
  } catch {
    return;
  }
}

function removeOwnFiles(rootDir: string, ownFiles: readonly string[]): void {
  for (const file of ownFiles) {
    try {
      fs.rmSync(assertSafeSyncOutPath(rootDir, file), { force: true });
    } catch {
      continue;
    }
  }
}

function removeHomeOrWarn(rootDir: string, ownFiles: readonly string[]): void {
  allowRemoval(rootDir);
  try {
    fs.rmSync(rootDir, { recursive: true, force: true });
  } catch (error) {
    removeOwnFiles(rootDir, ownFiles);
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    process.stderr.write(
      `::warning title=Agent folder::${rootDir} was not deleted (${code}). The result of the run is kept, and so are files that the agent wrote to its home. Fix: on a self-hosted machine, delete the folder by hand.\n`,
    );
  }
}

export function createIsolatedHomeLayout(tempRootDir?: string): IsolatedHomeLayout {
  const baseTemp = tempRootDir ?? os.tmpdir();
  const rootDir = fs.mkdtempSync(path.join(baseTemp, "automation-harness-"));
  fs.chmodSync(rootDir, 0o700);

  const homeDir = path.join(rootDir, "home");
  const xdgConfigHome = path.join(rootDir, "xdg-config");
  const xdgDataHome = path.join(rootDir, "xdg-data");

  for (const dir of [homeDir, xdgConfigHome, xdgDataHome]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  shareGhExtensions([xdgDataHome, path.join(homeDir, ".local", "share")]);

  const createdFiles: string[] = [];

  return {
    rootDir,
    homeDir,
    xdgConfigHome,
    xdgDataHome,
    createdFiles,
    writeFile(relativePath: string, content: string): string {
      const targetPath = writeIsolatedOutputFile(
        rootDir,
        path.join(rootDir, relativePath),
        content,
        0o600,
      );
      createdFiles.push(targetPath);
      return targetPath;
    },
    cleanup(): void {
      removeHomeOrWarn(rootDir, createdFiles);
    },
  };
}

function copySafeBaseEnv(
  source: Readonly<Record<string, string | undefined>>,
  strict: boolean,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (strict && STRICT_ISOLATION_STRIPPED_BASE_ENV_KEYS.has(key)) {
      continue;
    }
    const val = source[key];
    if (typeof val === "string" && val !== "") {
      env[key] = val;
    }
  }
  return env;
}

function applyCredentialToEnv(
  env: Record<string, string>,
  credential: AgentInvocation["credential"],
): void {
  if (credential.value !== "" && credential.envVar.trim() !== "") {
    env[credential.envVar.trim()] = credential.value;
  }
  if (credential.extraEnv === undefined) return;
  for (const [k, v] of Object.entries(credential.extraEnv)) {
    if (k.trim() !== "") {
      env[k] = v;
    }
  }
}

export function buildIsolatedDriverEnv(params: {
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly layout: IsolatedHomeLayout;
  readonly invocation: AgentInvocation;
  readonly driverVars?: Readonly<Record<string, string>> | undefined;
  readonly strictIsolation?: boolean | undefined;
}): Readonly<Record<string, string>> {
  const strict = Boolean(params.strictIsolation) || Boolean(params.invocation.strictIsolation);
  const env = copySafeBaseEnv(params.baseEnv ?? process.env, strict);

  assertSafeExtraEnv(params.invocation.extraEnv);
  if (params.invocation.extraEnv !== undefined) {
    Object.assign(env, params.invocation.extraEnv);
  }

  env.HOME = params.layout.homeDir;
  env.USERPROFILE = params.layout.homeDir;
  env.XDG_CONFIG_HOME = params.layout.xdgConfigHome;
  env.XDG_DATA_HOME = params.layout.xdgDataHome;
  env.TRACEPARENT = params.invocation.traceparent;
  Object.assign(env, MISSING_COMMAND_VARIABLES);

  applyCredentialToEnv(env, params.invocation.credential);
  Object.assign(env, params.driverVars);

  return Object.freeze(env);
}
