/**
 * Biome JS/TS static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { parseBiomeJsonFindings } from "#automation-core/checks";

import {
  collectChangedMatching,
  runConfiguredFileScopedRatchet,
} from "./file-scoped.mjs";
import { JS_TS_PATTERN } from "./git-snapshots.mjs";
import { parseJsonConfig } from "./json-config.mjs";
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
 * Resolve `biome` trusted command, base config, and the complexity preset path of the standards
 * checkout. The preset applies even when the base config extends a copy of it, because a pull
 * request can weaken that copy.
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

  const preset = standardsDir
    ? path.join(standardsDir, "components", "biome", "biome-complexity.json")
    : "";
  const complexityPath = preset && fs.existsSync(preset) ? preset : "";

  return { cmd, configPath, complexityPath };
}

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
 * Execute `biome check --reporter=json` over `targets` in `cwd`, layering
 * `biome-complexity.json` when available and failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {readonly string[]} targets
 * @param {{ readonly cmd: readonly string[]; readonly configPath: string; readonly complexityPath: string }} inv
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
      command.push(`--config-path=${tempConfigPath}`);
    } else if (inv.configPath) {
      command.push(`--config-path=${inv.configPath}`);
    }
    command.push("--", ...targets);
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
  const { rootDir, env, snapshot } = ctx;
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
    return scanBiome(ctx);
  } finally {
    removeDependencyLinks(links);
  }
}

const BIOME_CONFIG_PATTERN =
  /(?:^|\/)(?:\.?biome[^/]*\.jsonc?|\.gitignore|\.ignore|\.editorconfig)$|\.grit$/u;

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
      listOnBase(
        (file) =>
          JSON_PATTERN.test(file) &&
          (folder === "./" || file.startsWith(folder)),
      ),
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
    filePattern: BIOME_FILE_PATTERN,
    emptyMessage: "No JS/TS files found",
    resolveFullTargets: (matchingFiles) =>
      includePlugins
        ? ["."]
        : matchingFiles.filter((p) => !p.startsWith("plugins/")),
    scanDir: (cwd, targets) =>
      targets.length === 0
        ? []
        : runBiome(
            cwd,
            targets,
            resolveBiomeInvocation(cwd, standardsDir, env),
            env,
          ),
  });
}
