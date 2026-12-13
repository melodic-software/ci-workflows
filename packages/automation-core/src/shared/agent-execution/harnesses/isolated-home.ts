/**
 * Isolated temporary `$HOME` (`0700` dir / `0600` config files) and sanitized environment
 * construction for ALL 5 Zone 2 harness drivers (including `claude-code`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentInvocation } from "#shared/kernel/index.ts";
import {
  SAFE_BASE_ENV_KEYS,
  STRIPPED_PROVIDER_ENV_KEYS,
} from "../constants.ts";
import { writeIsolatedOutputFile } from "../security.ts";

export interface IsolatedHomeLayout {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly xdgDataHome: string;
  readonly codexHome: string;
  readonly geminiHome: string;
  readonly createdFiles: readonly string[];
  writeFile(relativePath: string, content: string): string;
  cleanup(): void;
}

/**
 * Allocates an isolated `0700` home hierarchy outside the user's host `$HOME` so harnesses
 * never inherit local plugins, OAuth sessions, hooks, or global MCP configs.
 */
export function createIsolatedHomeLayout(
  tempRootDir?: string,
): IsolatedHomeLayout {
  const baseTemp = tempRootDir ?? os.tmpdir();
  const rootDir = fs.mkdtempSync(path.join(baseTemp, "automation-harness-"));
  fs.chmodSync(rootDir, 0o700);

  const homeDir = path.join(rootDir, "home");
  const xdgConfigHome = path.join(rootDir, "xdg-config");
  const xdgDataHome = path.join(rootDir, "xdg-data");
  const codexHome = path.join(rootDir, "codex-home");
  const geminiHome = path.join(rootDir, "gemini-home");

  for (const dir of [
    homeDir,
    xdgConfigHome,
    xdgDataHome,
    codexHome,
    geminiHome,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const createdFiles: string[] = [];

  return {
    rootDir,
    homeDir,
    xdgConfigHome,
    xdgDataHome,
    codexHome,
    geminiHome,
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
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

/**
 * Builds an isolated process environment containing only safe base OS keys, traceparent,
 * isolated XDG/HOME paths, and the resolved runtime credential.
 */
export function buildIsolatedDriverEnv(params: {
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly layout: IsolatedHomeLayout;
  readonly invocation: AgentInvocation;
  readonly driverVars?: Readonly<Record<string, string>> | undefined;
}): Readonly<Record<string, string>> {
  const source = params.baseEnv ?? process.env;
  const env: Record<string, string> = {};

  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = source[key];
    if (typeof val === "string" && val !== "") {
      env[key] = val;
    }
  }
  for (const stripped of STRIPPED_PROVIDER_ENV_KEYS) {
    delete env[stripped];
  }

  env.HOME = params.layout.homeDir;
  env.USERPROFILE = params.layout.homeDir;
  env.XDG_CONFIG_HOME = params.layout.xdgConfigHome;
  env.XDG_DATA_HOME = params.layout.xdgDataHome;
  env.TRACEPARENT = params.invocation.traceparent;

  const { credential } = params.invocation;
  if (credential.value !== "" && credential.envVar.trim() !== "") {
    env[credential.envVar.trim()] = credential.value;
  }
  if (credential.extraEnv !== undefined) {
    for (const [k, v] of Object.entries(credential.extraEnv)) {
      if (k.trim() !== "") {
        env[k] = v;
      }
    }
  }
  if (params.driverVars !== undefined) {
    for (const [k, v] of Object.entries(params.driverVars)) {
      env[k] = v;
    }
  }

  return Object.freeze(env);
}
