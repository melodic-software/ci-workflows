/**
 * Biome JS/TS static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseBiomeJsonFindings } from "#factory-core/checks";
import { rebaseConfigPath, runFileScopedRatchet } from "./file-scoped.mjs";
import { JS_TS_PATTERN } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
} from "./npm-provisioner.mjs";

const PINNED_BIOME_VERSION = "2.6.9";

/**
 * Resolve `biome` trusted command and config path.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
function resolveBiomeInvocation(rootDir, standardsDir, env) {
  const cmd = resolveTrustedNpmBinary(
    "biome",
    `@biomejs/biome@${PINNED_BIOME_VERSION}`,
    env,
  );
  const candidates = [
    path.join(rootDir, "biome.json"),
    path.join(rootDir, "biome.jsonc"),
    standardsDir ? path.join(standardsDir, "biome.jsonc") : "",
    standardsDir ? path.join(standardsDir, "biome.json") : "",
    standardsDir
      ? path.join(standardsDir, "components", "biome", "biome.json")
      : "",
  ].filter(Boolean);
  const configPath = candidates.find((p) => fs.existsSync(p)) ?? "";
  return { cmd, configPath };
}

/**
 * Execute `biome check --reporter=json` over `targets` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runBiome(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--reporter=json"];
  if (inv.configPath) args.push(`--config-path=${inv.configPath}`);
  args.push(...targets);
  const res = spawnSync(inv.cmd[0], args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assertProcessSucceeded("biome", res, [0, 1]);
  assertValidJsonPayload("biome", res.stdout || "", "object");
  return parseBiomeJsonFindings(res.stdout || "", cwd);
}

/**
 * Run Biome ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkBiome(ctx) {
  const {
    rootDir,
    env,
    mode,
    maxFindings,
    snapshot,
    standardsDir,
    includePlugins,
  } = ctx;
  /** @type {{ readonly cmd: readonly string[]; readonly configPath: string } | null} */
  let inv = null;
  return runFileScopedRatchet({
    tool: "biome",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: JS_TS_PATTERN,
    emptyMessage: "No JS/TS files found",
    resolveFullTargets: (matchingFiles) =>
      includePlugins
        ? ["."]
        : matchingFiles.filter((p) => !p.startsWith("plugins/")),
    scanDir: (cwd, targets) => {
      if (!inv) inv = resolveBiomeInvocation(rootDir, standardsDir, env);
      return runBiome(
        cwd,
        targets,
        { ...inv, configPath: rebaseConfigPath(inv.configPath, rootDir, cwd) },
        env,
      );
    },
  });
}
