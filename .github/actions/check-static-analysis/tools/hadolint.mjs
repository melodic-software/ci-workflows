/**
 * Hadolint Dockerfile static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { parseHadolintJsonFindings } from "#automation-core/checks";

import { runFileScopedRatchet } from "./file-scoped.mjs";
import { DOCKERFILE_PATTERN } from "./git-snapshots.mjs";
import { hasCommand, runScanner } from "./npm-provisioner.mjs";

/**
 * Resolve repo-local `.hadolint.yaml`/`.hadolint.yml` or fall back to `standards/.hadolint.yaml`.
 * @param {string} cwd
 * @param {string} standardsDir
 * @returns {string}
 */
export function resolveHadolintConfig(cwd, standardsDir) {
  for (const name of [".hadolint.yaml", ".hadolint.yml"]) {
    const local = path.join(cwd, name);
    if (fs.existsSync(local)) return local;
  }
  const stdDir = String(standardsDir || "").trim();
  if (stdDir) {
    const stdCfg = path.join(stdDir, ".hadolint.yaml");
    if (fs.existsSync(stdCfg)) return stdCfg;
  }
  return "";
}

/**
 * Execute `hadolint -f json` over `targets` in `cwd`.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function runHadolint(cwd, targets, standardsDir, env) {
  if (targets.length === 0) return [];
  if (!hasCommand("hadolint", env)) {
    throw new Error("hadolint is not on PATH");
  }
  const configPath = resolveHadolintConfig(cwd, standardsDir);
  return runScanner({
    tool: "hadolint",
    command: [
      "hadolint",
      "-f",
      "json",
      ...(configPath ? ["--config", configPath] : []),
      ...targets,
    ],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout }) => parseHadolintJsonFindings(stdout, cwd),
  });
}

/**
 * Run Hadolint Dockerfile ratchet check against `ctx.rootDir`.
 * @param {Record<string, any>} ctx
 */
export function checkHadolint(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot, standardsDir } = ctx;
  return runFileScopedRatchet({
    tool: "hadolint",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: DOCKERFILE_PATTERN,
    emptyMessage: "No Dockerfiles found",
    scanDir: (cwd, targets) =>
      runHadolint(cwd, targets, standardsDir || "", env),
  });
}
