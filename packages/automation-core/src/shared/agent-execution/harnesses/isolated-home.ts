import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { SAFE_BASE_ENV_KEYS } from "../constants.ts";
import { writeIsolatedOutputFile } from "../security.ts";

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
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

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
  Object.assign(env, params.driverVars);

  return Object.freeze(env);
}
