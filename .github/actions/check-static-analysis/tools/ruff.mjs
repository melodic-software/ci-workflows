/**
 * 22-family Ruff Python static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseRuffJsonFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { PY_PATTERN } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  hasCommand,
} from "./npm-provisioner.mjs";

const PINNED_RUFF_VERSION = "0.16.10";
const COMPLEXITY_RULE_CODES = Object.freeze(["C901", "PLR0913"]);

/**
 * Resolve `ruff` trusted command, preferring synced `.github/standards/ruff/ruff-complexity.toml`
 * when present, or composing `--config <consumer-config> --extend-select C901,PLR0913` when downloaded.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveRuffInvocation(rootDir, standardsDir, env) {
  const cmd = hasCommand("ruff", env)
    ? ["ruff"]
    : ["uvx", `ruff@${PINNED_RUFF_VERSION}`];

  const syncedComplexity = path.join(
    rootDir,
    ".github",
    "standards",
    "ruff",
    "ruff-complexity.toml",
  );
  if (fs.existsSync(syncedComplexity)) {
    return { cmd, configPath: syncedComplexity, extendSelect: [] };
  }

  const repoRuff = path.join(rootDir, "ruff.toml");
  const repoPyproject = path.join(rootDir, "pyproject.toml");
  const hasPyprojectRuff =
    fs.existsSync(repoPyproject) &&
    /\[tool\.ruff\b/u.test(fs.readFileSync(repoPyproject, "utf8"));
  const standardsComplexity = standardsDir
    ? path.join(standardsDir, "components", "ruff", "ruff-complexity.toml")
    : "";
  const standardsRuff = standardsDir
    ? path.join(standardsDir, "ruff.toml")
    : "";

  if (fs.existsSync(repoRuff)) {
    return {
      cmd,
      configPath: repoRuff,
      extendSelect: standardsDir ? [...COMPLEXITY_RULE_CODES] : [],
    };
  }
  if (hasPyprojectRuff) {
    return {
      cmd,
      configPath: repoPyproject,
      extendSelect: standardsDir ? [...COMPLEXITY_RULE_CODES] : [],
    };
  }
  if (standardsRuff && fs.existsSync(standardsRuff)) {
    return {
      cmd,
      configPath: standardsRuff,
      extendSelect:
        standardsComplexity && fs.existsSync(standardsComplexity)
          ? [...COMPLEXITY_RULE_CODES]
          : [],
    };
  }
  if (standardsComplexity && fs.existsSync(standardsComplexity)) {
    return { cmd, configPath: standardsComplexity, extendSelect: [] };
  }
  return { cmd, configPath: "", extendSelect: [] };
}

/**
 * Execute `ruff check --output-format=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string; readonly extendSelect: readonly string[] }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runRuff(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--output-format=json"];
  if (inv.configPath) args.push("--config", inv.configPath);
  if (inv.extendSelect.length > 0) {
    args.push("--extend-select", inv.extendSelect.join(","));
  }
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
  /** @type {{ readonly cmd: readonly string[]; readonly configPath: string; readonly extendSelect: readonly string[] } | null} */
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
      return runRuff(cwd, targets, inv, env);
    },
  });
}
