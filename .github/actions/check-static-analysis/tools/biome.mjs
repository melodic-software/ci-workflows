/**
 * Biome static-analysis adapter for `check-static-analysis`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseBiomeJsonFindings } from "#automation-core/checks";

import { collectChangedMatching, runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { JS_TS_PATTERN, LOCKFILE_PATTERN } from "./git-snapshots.mjs";
import { parseJsonConfig } from "./json-config.mjs";
import { assertValidJsonPayload, resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import { installTouchedPackageDependencies, removeDependencyLinks } from "./package-deps.mjs";

const PINNED_BIOME_VERSION = "2.6.11";
export const BIOME = {
  binary: "biome",
  npmPackage: "@biomejs/biome",
  version: PINNED_BIOME_VERSION,
};

/**
 * Resolve the trusted `biome` command and the configuration files to layer; a later file wins.
 * The complexity preset is last so that a rule in the repository's root file cannot weaken it.
 * @param {string} rootDir
 * @param {string} standardsDir
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveBiomeInvocation(rootDir, standardsDir, env) {
  const cmd = resolveTrustedNpmBinary(BIOME, env);
  const standardsFile = (...parts) => (standardsDir ? path.join(standardsDir, ...parts) : "");
  const rules = standardsFile("components", "biome", "biome.json");
  const complexity = standardsFile("components", "biome", "biome-complexity.json");
  const repositoryFile = ["biome.json", "biome.jsonc"]
    .map((name) => path.join(rootDir, name))
    .find((p) => fs.existsSync(p));
  const configPaths = [rules, repositoryFile, complexity].filter((p) => p && fs.existsSync(p));
  return { cmd, configPaths };
}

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

function relativeGitDir(cwd) {
  const args = ["rev-parse", "--path-format=relative", "--git-dir"];
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}

function writeLayeredConfig(configDir, cwd, configPaths) {
  const useIgnoreFile = fs.existsSync(path.join(cwd, ".gitignore"));
  const config = {
    root: true,
    extends: configPaths,
    vcs: { enabled: true, clientKind: "git", useIgnoreFile },
  };
  fs.writeFileSync(path.join(configDir, "biome.json"), JSON.stringify(config));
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
  const configDir = fs.mkdtempSync(path.join(cwd, relativeGitDir(cwd), "sa-biome-cfg-"));
  try {
    writeLayeredConfig(configDir, cwd, inv.configPaths);
    return runScanner({
      tool: "biome",
      command: [
        ...inv.cmd,
        "check",
        "--reporter=json",
        "--no-errors-on-unmatched",
        `--config-path=${path.join(path.relative(cwd, configDir), "biome.json")}`,
        "--",
        ...targets,
      ],
      cwd,
      env,
      findingsExitCodes: [1],
      parse: ({ stdout, stderr }) => {
        assertValidJsonPayload("biome", stdout, "object", biomeErrorDetail(stderr));
        return parseBiomeJsonFindings(stdout, cwd);
      },
    }).filter(({ file }) => !LOCKFILE_PATTERN.test(file));
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

/**
 * Run Biome ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkBiome(ctx) {
  const { rootDir, env, snapshot } = ctx;
  const changed = collectChangedMatching(rootDir, snapshot, JS_TS_PATTERN);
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
    return scanBiome(ctx);
  } finally {
    removeDependencyLinks(links);
  }
}

const BIOME_JSON = String.raw`\.?biome[^/]*\.jsonc?`;
const BIOME_CONFIG_PATTERN = new RegExp(
  String.raw`(?:^|\/)(?:${BIOME_JSON}|\.gitignore|\.ignore|\.editorconfig)$|\.grit$`,
  "u",
);
const NOT_COMPARED = String.raw`(?:^|\/)${BIOME_JSON}|${LOCKFILE_PATTERN.source}`;
export const BIOME_PATTERN = new RegExp(
  String.raw`\.(?:[cm]?[jt]s|[jt]sx|css|jsonc?)$(?<!${NOT_COMPARED})`,
  "u",
);

const JSON_PATTERN = /\.jsonc?$/u;
const PACKAGE_NAME_PATTERN = /^(?:@[^/]+\/)?[^./][^/]*/u;

function parseOrEmpty(text) {
  try {
    return parseJsonConfig(text) ?? {};
  } catch {
    return {};
  }
}

function listWorkspaceConfig(specifier, { listOnBase, readTextOnBase }) {
  const [name] = PACKAGE_NAME_PATTERN.exec(specifier) ?? [];
  if (name === undefined) return [];
  return listOnBase((file) => path.posix.basename(file) === "package.json")
    .filter((file) => parseOrEmpty(readTextOnBase(file)).name === name)
    .map((file) => path.posix.join(path.posix.dirname(file), "/"))
    .flatMap((folder) =>
      listOnBase((file) => JSON_PATTERN.test(file) && (folder === "./" || file.startsWith(folder))),
    );
}

function listExtendedByBiome({ text, folders, ...base }) {
  return [parseOrEmpty(text).extends ?? []]
    .flat()
    .filter((specifier) => typeof specifier === "string")
    .flatMap((specifier) => [
      ...folders.map((folder) => path.posix.join(folder, specifier)),
      ...listWorkspaceConfig(specifier, base),
    ]);
}

function scanBiome(ctx) {
  const { env, standardsDir, includePlugins } = ctx;
  return runConfiguredFileScopedRatchet(ctx, {
    tool: "biome",
    isConfig: (file) => BIOME_CONFIG_PATTERN.test(file),
    listExtended: listExtendedByBiome,
    isUnusedSuppression: ({ code }) => code === "suppressions/unused",
    filePattern: BIOME_PATTERN,
    emptyMessage: "No JS, TS, CSS or JSON files found",
    resolveFullTargets: (matchingFiles) =>
      includePlugins ? ["."] : matchingFiles.filter((p) => !p.startsWith("plugins/")),
    scanDir: (cwd, targets) =>
      targets.length === 0
        ? []
        : runBiome(cwd, targets, resolveBiomeInvocation(cwd, standardsDir, env), env),
  });
}
