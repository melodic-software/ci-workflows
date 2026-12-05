/**
 * Vulture Python dead-code static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";

import { parseVultureTextFindings } from "../../../../packages/factory-core/src/slices/checks/index.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import { assertProcessSucceeded, hasCommand } from "./npm-provisioner.mjs";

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
  const args = [
    ...cmd.slice(1),
    "--min-confidence",
    "80",
    "--exclude",
    ".git,node_modules,fixtures,testdata,__pycache__,.venv,vendor",
    ...targets,
  ];
  const res = spawnSync(cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("vulture", res, [0, 3]);
  const findings = parseVultureTextFindings(res.stdout || "", cwd);
  if (res.status === 3 && findings.length === 0) {
    throw new Error("vulture exited 3 without parseable findings");
  }
  return findings;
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
