/**
 * Biome JS/TS static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { parseBiomeJsonFindings } from "#automation-core/checks";

import {
  collectChangedMatching,
  runFileScopedRatchet,
} from "./file-scoped.mjs";
import { JS_TS_PATTERN } from "./git-snapshots.mjs";
import {
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
  runScanner,
} from "./npm-provisioner.mjs";
import {
  installTouchedPackageDependencies,
  removeDependencyLinks,
} from "./package-deps.mjs";

const PINNED_BIOME_VERSION = "2.6.11";

/**
 * Resolve the trusted `biome` command and the configuration files to layer, where a later file
 * wins: the standards rules, the repository's root file, the standards complexity preset. The
 * preset comes last so that a pull request cannot weaken it. Without a root file, the root file
 * of the standards checkout applies instead, which extends the standards rules itself.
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
  const standardsFile = (...parts) =>
    standardsDir ? path.join(standardsDir, ...parts) : "";
  const rules = standardsFile("components", "biome", "biome.json");
  const complexity = standardsFile(
    "components",
    "biome",
    "biome-complexity.json",
  );
  const repositoryFile = firstExisting([
    path.join(rootDir, "biome.json"),
    path.join(rootDir, "biome.jsonc"),
  ]);
  const base = repositoryFile
    ? [rules, repositoryFile]
    : [
        firstExisting([
          standardsFile("biome.jsonc"),
          standardsFile("biome.json"),
          rules,
        ]),
      ];
  const configPaths = [...base, complexity].filter(
    (p) => p && fs.existsSync(p),
  );
  return { cmd, configPaths };
}

/** @param {readonly string[]} candidates */
const firstExisting = (candidates) =>
  candidates.find((p) => p && fs.existsSync(p)) ?? "";

const LAYERED_CONFIG_DIR_PREFIX = ".sa-biome-cfg-";

/**
 * Keep only biome's `×` error lines so the config error survives the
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
 * Execute `biome check --reporter=json` over `targets` in `cwd` with the layered configuration,
 * failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPaths: readonly string[] }} inv
 * @param {NodeJS.ProcessEnv} env
 */
function runBiome(cwd, targets, inv, env) {
  if (targets.length === 0) return [];
  const command = [
    ...inv.cmd,
    "check",
    "--reporter=json",
    "--no-errors-on-unmatched",
  ];
  let tempConfigDir = "";
  try {
    if (inv.configPaths.length > 0) {
      tempConfigDir = fs.mkdtempSync(path.join(cwd, LAYERED_CONFIG_DIR_PREFIX));
      const tempConfigPath = path.join(tempConfigDir, "biome.json");
      fs.writeFileSync(
        tempConfigPath,
        JSON.stringify({ root: false, extends: inv.configPaths }),
        "utf8",
      );
      command.push(`--config-path=${tempConfigPath}`);
    }
    command.push(...targets);
    const findings = runScanner({
      tool: "biome",
      command,
      cwd,
      env,
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) => {
        assertValidJsonPayload(
          "biome",
          stdout,
          "object",
          biomeErrorDetail(stderr),
        );
        return parseBiomeJsonFindings(stdout, cwd);
      },
    });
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
  /** @type {{ readonly cmd: readonly string[]; readonly configPaths: readonly string[] } | null} */
  let inv = null;
  const changed = collectChangedMatching(rootDir, snapshot, BIOME_FILE_PATTERN);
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
 * @param {() => { readonly cmd: readonly string[]; readonly configPaths: readonly string[] }} invocation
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
