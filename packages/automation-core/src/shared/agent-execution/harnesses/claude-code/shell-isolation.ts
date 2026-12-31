import path from "node:path";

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

// Why: Claude Code reads these itself, outside the sandbox and with the model credential. A shell command that changes one could start a program there.
const HARNESS_CONTROL_PATHS: readonly string[] = Object.freeze([
  ...STARTUP_FILES,
  "branch-config",
  "home/.claude",
  "home/.claude.json",
  "xdg-config",
]);

// Why: the sandbox puts an unreadable placeholder where a denied file is missing. Bash then prints an error for each command, and Git stops.
export function createStartupFiles(
  writeFile: (relativePath: string, content: string) => string,
): void {
  for (const file of STARTUP_FILES) writeFile(file, "");
}

// Why: package tools and other checkouts need space outside the repository. The rest stays closed, because the job loads code from its temporary folder after the agent ends, in a process that holds the logins.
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
): {
  readonly readOnlyPaths: readonly string[];
  readonly env: Readonly<Record<string, string>>;
} {
  const { standardsDir } = invocation;
  // Why: only the sandbox keeps a shell command from writing to the checkout.
  if (standardsDir === undefined || !sandboxEnabled || !loadsShell(invocation)) {
    return { readOnlyPaths: [], env: {} };
  }
  return { readOnlyPaths: [standardsDir], env: standardsVariables(standardsDir) };
}

const PACKAGE_DIRS: readonly string[] = Object.freeze(["agent-dotnet", "agent-go", "agent-python"]);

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
  // Why: the scrub turns auto mode off and mounts .github, scripts and the lock files read-only for the shell. With the sandbox on, its settings and the MCP configuration hide the credentials instead.
  const hasOpenShell = loadsShell(invocation) && !sandboxEnabled;
  return { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: hasOpenShell ? "1" : "0" };
}
