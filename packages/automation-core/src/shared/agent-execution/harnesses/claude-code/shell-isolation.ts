import path from "node:path";

import { AGENT_SETUP_DIR } from "#shared/configuration/index.ts";
import type { AgentCredential, AgentInvocation } from "#shared/kernel/index.ts";

import { STRIPPED_PROVIDER_ENV_KEYS } from "../../constants.ts";
import { standardsVariables } from "../driver-common.ts";
import { loadsShell } from "./tools.ts";

const STARTUP_FILES: readonly string[] = Object.freeze(
  [
    ".bash_login",
    ".bash_profile",
    ".bashrc",
    ".gitconfig",
    ".profile",
    ".zlogin",
    ".zprofile",
    ".zshenv",
    ".zshrc",
  ].map((name) => `home/${name}`),
);

const HARNESS_CONTROL_PATHS: readonly string[] = Object.freeze([
  ...STARTUP_FILES,
  "branch-config",
  "home/.claude",
  "home/.claude.json",
  "xdg-config",
]);

export function createStartupFiles(
  writeFile: (relativePath: string, content: string) => string,
): void {
  for (const file of STARTUP_FILES) writeFile(file, "");
}

/** Claude Code runs this file before each shell command, and its own programs keep their PATH: https://code.claude.com/docs/en/env-vars */
export function extendShellPath(
  { shellPath }: AgentInvocation,
  writeFile: (relativePath: string, content: string) => string,
): Readonly<Record<string, string>> {
  if (shellPath === undefined) return {};
  return {
    CLAUDE_ENV_FILE: writeFile(
      "home/.claude/shell-path.sh",
      `export PATH=${JSON.stringify(`${shellPath}:$PATH`)}\n`,
    ),
  };
}

export function writeLimits(harnessRoot: string): {
  readonly allowed: readonly string[];
  readonly denied: readonly string[];
} {
  const inRoot = (entry: string) => path.join(harnessRoot, entry);
  return {
    allowed: ["/tmp", inRoot("home"), inRoot("xdg-data")],
    denied: HARNESS_CONTROL_PATHS.map(inRoot),
  };
}

export function shareStandards(
  invocation: AgentInvocation,
  sandboxEnabled: boolean,
): { readonly readOnlyPaths: readonly string[]; readonly env: Readonly<Record<string, string>> } {
  const { standardsDir } = invocation;
  if (standardsDir === undefined || !sandboxEnabled || !loadsShell(invocation)) {
    return { readOnlyPaths: [], env: {} };
  }
  return { readOnlyPaths: [standardsDir], env: standardsVariables(standardsDir) };
}

const PACKAGE_DIRS: readonly string[] = Object.freeze([
  "agent-dotnet",
  "agent-go",
  "agent-python",
  AGENT_SETUP_DIR,
]);

export function sharePackages(
  invocation: AgentInvocation,
  sandboxEnabled: boolean,
  runnerTemp: string = process.env.RUNNER_TEMP ?? "",
): { readonly readOnlyPaths: readonly string[] } {
  const confined = invocation.blockOutsideReads && sandboxEnabled && loadsShell(invocation);
  if (!confined || !path.isAbsolute(runnerTemp)) {
    return { readOnlyPaths: [] };
  }
  return { readOnlyPaths: PACKAGE_DIRS.map((name) => path.join(runnerTemp, name)) };
}

export function hiddenNames(credential: AgentCredential): readonly string[] {
  return [
    ...new Set(
      [
        credential.envVar.trim(),
        ...Object.keys(credential.extraEnv ?? {}),
        ...STRIPPED_PROVIDER_ENV_KEYS,
      ].filter((name) => name !== ""),
    ),
  ];
}

export function envScrub(
  invocation: AgentInvocation,
  sandboxEnabled: boolean,
): Readonly<Record<string, string>> {
  const hasOpenShell = loadsShell(invocation) && !sandboxEnabled;
  return { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: hasOpenShell ? "1" : "0" };
}
