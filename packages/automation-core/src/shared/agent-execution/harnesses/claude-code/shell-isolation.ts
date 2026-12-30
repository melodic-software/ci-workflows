import fs from "node:fs";
import path from "node:path";

import type { AgentCredential } from "#shared/kernel/index.ts";

import { STRIPPED_PROVIDER_ENV_KEYS } from "../../constants.ts";

// Why: Claude Code reads these itself, outside the sandbox and with the model credential. A shell command that changes one could start a program there.
const HARNESS_CONTROL_PATHS: readonly string[] = Object.freeze([
  "branch-config",
  "home/.claude",
  "home/.claude.json",
  "home/.gitconfig",
  "xdg-config",
]);

// Why: later steps of the job run these outside the sandbox.
function runnerControlPaths(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const temp = (env.RUNNER_TEMP ?? "").trim();
  const workspace = (env.RUNNER_WORKSPACE ?? "").trim();
  return [
    ...(temp === "" ? [] : [path.join(temp, "_runner_file_commands")]),
    ...(workspace === "" ? [] : [path.join(path.dirname(workspace), "_actions")]),
  ].filter((entry) => fs.existsSync(entry));
}

export function shellWriteDenials(
  harnessRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  return [
    ...HARNESS_CONTROL_PATHS.map((entry) => path.join(harnessRoot, entry)),
    ...runnerControlPaths(env),
  ];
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
