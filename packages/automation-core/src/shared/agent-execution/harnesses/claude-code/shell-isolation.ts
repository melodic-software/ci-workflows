import path from "node:path";

import type { AgentCredential } from "#shared/kernel/index.ts";

import { STRIPPED_PROVIDER_ENV_KEYS } from "../../constants.ts";

// Why: Claude Code reads these itself, outside the sandbox and with the model credential. A shell command that changes one could start a program there.
const HARNESS_CONTROL_PATHS: readonly string[] = Object.freeze([
  "branch-config",
  ...[".bash_login", ".bash_profile", ".bashrc", ".profile"].map((name) => `home/${name}`),
  "home/.claude",
  "home/.claude.json",
  "home/.gitconfig",
  ...[".zlogin", ".zprofile", ".zshenv", ".zshrc"].map((name) => `home/${name}`),
  "xdg-config",
]);

// Why: package tools and other checkouts need space outside the repository. The rest stays closed, because the job loads code from its temporary folder after the agent ends, in a process that holds the logins.
export function shellWriteLimits(harnessRoot: string): {
  readonly allowed: readonly string[];
  readonly denied: readonly string[];
} {
  const inRoot = (entry: string) => path.join(harnessRoot, entry);
  return {
    allowed: ["/tmp", inRoot("home"), inRoot("xdg-data")],
    denied: HARNESS_CONTROL_PATHS.map(inRoot),
  };
}

export function secretEnvNames(credential: AgentCredential): readonly string[] {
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

export function subprocessScrub(sandboxEnabled: boolean): Readonly<Record<string, string>> {
  // Why: the scrub also mounts .github, scripts and the lock files read-only for the shell. With the sandbox on, its settings and the MCP configuration hide the credentials instead.
  return { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: sandboxEnabled ? "0" : "1" };
}
