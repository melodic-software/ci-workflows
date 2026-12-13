/**
 * 22-family Ruff Python static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseRuffJsonFindings } from "#factory-core/checks";
import { rebaseConfigPath, runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  hasCommand,
} from "./npm-provisioner.mjs";

const PINNED_RUFF_VERSION = "0.16.10";

/**
 * Resolve `ruff` trusted command and 22-family config path.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function resolveRuffInvocation(rootDir, standardsDir, env) {
  const cmd = hasCommand("ruff", env)
    ? ["ruff"]
    : ["uvx", `ruff@${PINNED_RUFF_VERSION}`];
  const repoRuff = path.join(rootDir, "ruff.toml");
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  const hasPyprojectRuff =
    fs.existsSync(repoPyproject) &&
    /\[tool\.ruff\b/u.test(fs.readFileSync(repoPyproject, "utf8"));
  const standardsRuff = standardsDir
    ? path.join(standardsDir, "ruff.toml")
    : "";
  const configPath = fs.existsSync(repoRuff)
    ? repoRuff
    : hasPyprojectRuff
      ? repoPyproject
      : standardsRuff && fs.existsSync(standardsRuff)
        ? standardsRuff
        : "";
  return { cmd, configPath };
}

/**
 * Execute `ruff check --output-format=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runRuff(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--output-format=json"];
  if (inv.configPath) args.push("--config", inv.configPath);
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("ruff", res, [0, 1]);
  assertValidJsonPayload("ruff", res.stdout || "", "array");
  return parseRuffJsonFindings(res.stdout || "", cwd);
}

/**
 * Run Ruff ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkRuff(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  /** @type {{ readonly cmd: readonly string[]; readonly configPath: string } | null} */
  let inv = null;
  return runFileScopedRatchet({
    tool: "ruff",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: PY_PATTERN,
    emptyMessage: "No Python files found",
    scanDir: (cwd, targets) => {
      if (!inv) inv = resolveRuffInvocation(rootDir, standardsDir, env);
      return runRuff(
        cwd,
        targets,
        { ...inv, configPath: rebaseConfigPath(inv.configPath, rootDir, cwd) },
        env,
      );
    },
  });
}
