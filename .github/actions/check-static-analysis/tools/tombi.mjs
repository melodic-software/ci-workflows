/**
 * Tombi TOML static-analysis adapter for `check-static-analysis`.
 */

import { parseTombiGithubFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { TOML_PATTERN } from "./git-snapshots.mjs";
import { hasCommand, runScanner } from "./npm-provisioner.mjs";

const PINNED_TOMBI_VERSION = "1.12.1";

/**
 * Execute `tombi lint --offline --diagnostics-format github` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {NodeJS.ProcessEnv} env
 */
function runTombi(cwd, targets, env) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("tombi", env)
    ? ["tombi"]
    : ["uvx", `tombi@${PINNED_TOMBI_VERSION}`];
  return runScanner({
    tool: "tombi",
    command: [
      ...cmd,
      "lint",
      "--offline",
      "--diagnostics-format",
      "github",
      ...targets,
    ],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout, stderr }) =>
      parseTombiGithubFindings(`${stdout}\n${stderr}`, cwd),
  });
}

/**
 * Run Tombi TOML lint ratchet check against `ctx.rootDir`.
 * @param {Record<string, any>} ctx
 */
export function checkTombi(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot } = ctx;
  return runFileScopedRatchet({
    tool: "tombi",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: TOML_PATTERN,
    emptyMessage: "No TOML files found",
    scanDir: (cwd, targets) => runTombi(cwd, targets, env),
  });
}
