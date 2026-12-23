/**
 * Vulture Python dead-code static-analysis adapter for `check-static-analysis`.
 */

import { parseVultureTextFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import { hasCommand, runScanner } from "./npm-provisioner.mjs";

const PINNED_VULTURE_VERSION = "2.16";

/**
 * Execute `vulture --min-confidence 80` over `targets` in `cwd`, failing closed on execution errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {NodeJS.ProcessEnv} env
 */
function runVulture(cwd, targets, env) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("vulture", env)
    ? ["vulture"]
    : ["uvx", `vulture@${PINNED_VULTURE_VERSION}`];
  return runScanner({
    tool: "vulture",
    command: [
      ...cmd,
      "--min-confidence",
      "80",
      "--exclude",
      ".git,node_modules,fixtures,testdata,__pycache__,.venv,vendor",
      ...targets,
    ],
    cwd,
    env,
    findingsExitCodes: [3],
    parse: ({ stdout }) => parseVultureTextFindings(stdout, cwd),
  });
}

/**
 * Run Vulture dead-code ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkVulture(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot } = ctx;
  return runFileScopedRatchet({
    tool: "vulture",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets) => runVulture(cwd, targets, env),
  });
}
