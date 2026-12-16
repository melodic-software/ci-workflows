/**
 * yamllint YAML static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseYamllintParsableFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { YAML_PATTERN } from "./git-snapshots.mjs";
import { assertProcessSucceeded, hasCommand } from "./npm-provisioner.mjs";

const PINNED_YAMLLINT_VERSION = "1.38.0";

/**
 * Resolve repo-local `.yamllint` / `.yamllint.yaml` / `.yamllint.yml` or fall back to `standards/.yamllint.yaml`.
 * @param {string} cwd
 * @param {string} standardsDir
 * @returns {string}
 */
export function resolveYamllintConfig(cwd, standardsDir) {
  for (const name of [".yamllint", ".yamllint.yaml", ".yamllint.yml"]) {
    const local = path.join(cwd, name);
    if (fs.existsSync(local)) return local;
  }
  const stdDir = String(standardsDir || "").trim();
  if (stdDir) {
    const stdCfg = path.join(stdDir, ".yamllint.yaml");
    if (fs.existsSync(stdCfg)) return stdCfg;
  }
  return "";
}

/**
 * Execute `yamllint -f parsable` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function runYamllint(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  const cmd = hasCommand("yamllint", env)
    ? ["yamllint"]
    : ["uvx", `yamllint@${PINNED_YAMLLINT_VERSION}`];
  const configPath = resolveYamllintConfig(cwd, standardsDir);
  const args = [
    ...cmd.slice(1),
    "-f",
    "parsable",
    ...(configPath ? ["-c", configPath] : []),
    ...targets,
  ];
  const res = spawnSync(cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("yamllint", res, [0, 1, 2]);
  const findings = parseYamllintParsableFindings(res.stdout || "", cwd);
  if ((res.status === 1 || res.status === 2) && findings.length === 0) {
    throw new Error(
      `yamllint exited ${String(res.status)} without parseable findings`,
    );
  }
  return findings;
}

/**
 * Run yamllint ratchet check against `ctx.rootDir`.
 * @param {Record<string, any>} ctx
 */
export function checkYamllint(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "yamllint",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: YAML_PATTERN,
    emptyMessage: "No YAML files found",
    scanDir: (cwd, targets) =>
      runYamllint(cwd, targets, standardsDir || "", env),
  });
}
