/**
 * Tombi TOML static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";

import { parseTombiGithubFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { TOML_PATTERN } from "./git-snapshots.mjs";
import { assertProcessSucceeded, hasCommand } from "./npm-provisioner.mjs";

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
  const args = [
    ...cmd.slice(1),
    "lint",
    "--offline",
    "--diagnostics-format",
    "github",
    ...targets,
  ];
  const res = spawnSync(cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("tombi", res, [0, 1]);
  const findings = parseTombiGithubFindings(
    `${res.stdout || ""}\n${res.stderr || ""}`,
    cwd,
  );
  if (res.status === 1 && findings.length === 0) {
    throw new Error("tombi exited 1 without parseable findings");
  }
  return findings;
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
