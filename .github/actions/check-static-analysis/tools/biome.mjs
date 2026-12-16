/**
 * Biome JS/TS static-analysis adapter for `check-static-analysis`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseBiomeJsonFindings } from "#automation-core/checks";

import {
  collectChangedMatching,
  runFileScopedRatchet,
} from "./file-scoped.mjs";
import { JS_TS_PATTERN } from "./git-snapshots.mjs";
import {
  assertProcessSucceeded,
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
} from "./npm-provisioner.mjs";
import {
  installTouchedPackageDependencies,
  removeDependencyLinks,
} from "./package-deps.mjs";

const PINNED_BIOME_VERSION = "2.6.11";

/**
 * Resolve `biome` trusted command, base config, and optional complexity preset path.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveBiomeInvocation(rootDir, standardsDir, env) {
  const cmd = resolveTrustedNpmBinary(
    "biome",
    `@biomejs/biome@${PINNED_BIOME_VERSION}`,
    env,
  );
  const baseCandidates = [
    path.join(rootDir, "biome.json"),
    path.join(rootDir, "biome.jsonc"),
    standardsDir ? path.join(standardsDir, "biome.jsonc") : "",
    standardsDir ? path.join(standardsDir, "biome.json") : "",
    standardsDir
      ? path.join(standardsDir, "components", "biome", "biome.json")
      : "",
  ].filter(Boolean);
  const configPath = baseCandidates.find((p) => fs.existsSync(p)) ?? "";

  const complexityCandidates = [
    path.join(
      rootDir,
      ".github",
      "standards",
      "biome",
      "biome-complexity.json",
    ),
    standardsDir
      ? path.join(standardsDir, "components", "biome", "biome-complexity.json")
      : "",
  ].filter(Boolean);
  const complexityPath =
    complexityCandidates.find((p) => fs.existsSync(p)) ?? "";

  let alreadyExtendsComplexity = false;
  if (configPath && complexityPath) {
    try {
      alreadyExtendsComplexity = /biome-complexity\.json/u.test(
        fs.readFileSync(configPath, "utf8"),
      );
    } catch {
      alreadyExtendsComplexity = false;
    }
  }

  return {
    cmd,
    configPath,
    complexityPath: alreadyExtendsComplexity ? "" : complexityPath,
  };
}

const LAYERED_CONFIG_DIR_PREFIX = ".sa-biome-cfg-";

/**
 * Keep only biome's `×` error lines so the config error survives the 300-character
 * detail cap, which the leading info diagnostics would otherwise fill.
 * @param {string} stderr
 */
function biomeErrorDetail(stderr) {
  const errorLines = String(stderr || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("×"));
  return errorLines.length > 0 ? errorLines.join(" ") : stderr;
}

/**
 * Execute `biome check --reporter=json` over `targets` in `cwd`, layering
 * `biome-complexity.json` when available and failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string; readonly complexityPath: string }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runBiome(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const args = [...inv.cmd.slice(1), "check", "--reporter=json"];
  let tempConfigDir = "";
  try {
    if (inv.complexityPath) {
      const extendsList = inv.configPath
        ? [inv.configPath, inv.complexityPath]
        : [inv.complexityPath];
      tempConfigDir = fs.mkdtempSync(path.join(cwd, LAYERED_CONFIG_DIR_PREFIX));
      const tempConfigPath = path.join(tempConfigDir, "biome.json");
      fs.writeFileSync(
        tempConfigPath,
        JSON.stringify({ root: false, extends: extendsList }),
        "utf8",
      );
      args.push(`--config-path=${tempConfigPath}`);
    } else if (inv.configPath) {
      args.push(`--config-path=${inv.configPath}`);
    }
    args.push(...targets);
    const res = spawnSync(inv.cmd[0], args, {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    assertProcessSucceeded("biome", res, [0, 1]);
    assertValidJsonPayload(
      "biome",
      res.stdout || "",
      "object",
      biomeErrorDetail(res.stderr || ""),
    );
    const findings = parseBiomeJsonFindings(res.stdout || "", cwd);
    if (!tempConfigDir) return findings;
    const tempConfigPrefix = `${path.basename(tempConfigDir)}/`;
    return findings.filter((f) => !f.file.startsWith(tempConfigPrefix));
  } finally {
    if (tempConfigDir) {
      fs.rmSync(tempConfigDir, { recursive: true, force: true });
    }
  }
}

/** Files the biome ratchet scans, and whose packages get their dependencies installed. */
const BIOME_FILE_PATTERN = JS_TS_PATTERN;

/**
 * Run Biome ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkBiome(ctx) {
  const { rootDir, env, snapshot, standardsDir } = ctx;
  /** @type {{ readonly cmd: readonly string[]; readonly configPath: string; readonly complexityPath: string } | null} */
  let inv = null;
  const changed = collectChangedMatching(
    rootDir,
    snapshot.changedAll,
    BIOME_FILE_PATTERN,
  );
  const { links } =
    changed && snapshot.resolvedBaseRef
      ? installTouchedPackageDependencies(
          rootDir,
          {
            ref: snapshot.resolvedBaseRef,
            branch: snapshot.baseRef,
            defaultBranch: env.STATIC_ANALYSIS_DEFAULT_BRANCH || "",
          },
          changed,
          env,
        )
      : { links: [] };
  try {
    return scanBiome(ctx, () => {
      if (!inv) inv = resolveBiomeInvocation(rootDir, standardsDir, env);
      return inv;
    });
  } finally {
    removeDependencyLinks(links);
  }
}

/**
 * @param {Record<string, any>} ctx
 * @param {() => { readonly cmd: readonly string[]; readonly configPath: string; readonly complexityPath: string }} invocation
 */
function scanBiome(ctx, invocation) {
  const { rootDir, env, mode, maxFindings, snapshot, includePlugins } = ctx;
  return runFileScopedRatchet({
    tool: "biome",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: BIOME_FILE_PATTERN,
    emptyMessage: "No JS/TS files found",
    resolveFullTargets: (matchingFiles) =>
      includePlugins
        ? ["."]
        : matchingFiles.filter((p) => !p.startsWith("plugins/")),
    scanDir: (cwd, targets) => runBiome(cwd, targets, invocation(), env),
  });
}
