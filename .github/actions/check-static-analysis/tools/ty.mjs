/**
 * Astral `ty` 1.0 Python type-checking adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseTyConciseFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import { assertProcessSucceeded, hasCommand } from "./npm-provisioner.mjs";

const PINNED_TY_VERSION = "1.4.0";

/**
 * Build the `ty` environment so `standards/components/ty/ty.toml` is discovered
 * as user-level config (via `XDG_CONFIG_HOME` on POSIX and `APPDATA` on Windows)
 * while still allowing project-level `ty.toml` or `[tool.ty]` in `pyproject.toml`
 * to override per-repo settings.
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function buildTyEnv(standardsDir, env) {
  const stdDir = String(standardsDir || "").trim();
  const cfgPath = stdDir
    ? path.join(stdDir, "components", "ty", "ty.toml")
    : "";
  if (!cfgPath || !fs.existsSync(cfgPath)) return env;
  const cfgRoot = path.join(stdDir, "components");
  return {
    ...env,
    XDG_CONFIG_HOME: cfgRoot,
    APPDATA: cfgRoot,
  };
}

/**
 * Execute `ty check --output-format concise` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function runTy(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("ty", env)
    ? ["ty"]
    : ["uvx", `ty@${PINNED_TY_VERSION}`];
  const args = [
    ...cmd.slice(1),
    "check",
    "--force-exclude",
    "--output-format",
    "concise",
    "--no-progress",
    ...targets,
  ];
  const res = spawnSync(cmd[0], args, {
    cwd,
    env: buildTyEnv(standardsDir, env),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("ty", res, [0, 1]);
  const findings = parseTyConciseFindings(
    `${res.stdout || ""}\n${res.stderr || ""}`,
    cwd,
  );
  if (res.status === 1 && findings.length === 0) {
    throw new Error("ty exited 1 without parseable findings");
  }
  return findings;
}

/**
 * Run `ty` type-checking ratchet against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkTy(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "ty",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets) => runTy(cwd, targets, standardsDir || "", env),
  });
}
