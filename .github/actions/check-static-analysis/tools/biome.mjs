import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { parseBiomeJsonFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { collectChangedMatching, runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { JS_TS_PATTERN, LOCKFILE_PATTERN, listIgnoredTrackedFiles } from "./git-snapshots.mjs";
import { parseJsonConfig } from "./json-config.mjs";
import { assertValidJsonPayload, resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import { installTouchedPackageDependencies, removeDependencyLinks } from "./package-deps.mjs";
import { requireStandardsFile } from "./standards-config.mjs";

const PINNED_BIOME_VERSION = "2.6.11";
export const BIOME = {
  binary: "biome",
  npmPackage: "@biomejs/biome",
  version: PINNED_BIOME_VERSION,
};

const LAYERS_SCRIPT = path.posix.join("components", "lefthook", "lib", "biome-layers.mjs");

export function resolveBiomeInvocation(standardsDir, env) {
  return {
    cmd: resolveTrustedNpmBinary(BIOME, env),
    layersScript: requireStandardsFile("biome", standardsDir, LAYERS_SCRIPT),
  };
}

function biomeErrorDetail(stderr) {
  const errorLines = String(stderr || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("×"));
  return errorLines.length > 0 ? errorLines.join(" ") : stderr;
}

const RELATIVE_GIT_DIR = ["rev-parse", "--path-format=relative", "--git-dir"];

function relativeGitDir(cwd) {
  return execFileSync("git", RELATIVE_GIT_DIR, { cwd, encoding: "utf8" }).trimEnd();
}

const readsIgnoreFiles = (cwd) => fs.existsSync(path.join(cwd, ".gitignore"));

export function withLayeredConfig(cwd, { layersScript }, run) {
  const configDir = fs.mkdtempSync(path.join(cwd, relativeGitDir(cwd), "sa-biome-cfg-"));
  try {
    const config = path.relative(cwd, path.join(configDir, "biome.json"));
    execFileSync(process.execPath, [layersScript, config, "with-complexity"], { cwd });
    return run(config);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

function describeFormatFix(file) {
  const command = [
    `config="$(git ${RELATIVE_GIT_DIR.join(" ")})/biome-layers.json"`,
    `node "$STANDARDS_DIR/${LAYERS_SCRIPT}" "$config" with-complexity`,
    `biome format --write --config-path="$config" -- ${shellQuote(file)}`,
  ].join(" && ");
  return `File is not formatted. Fix: run \`${command}\` with Biome ${PINNED_BIOME_VERSION} on PATH and STANDARDS_DIR set to a checkout of melodic-software/standards. Not a fix: a biome-ignore comment, excluding the file or turning Biome off.`;
}

const HIDDEN_FILE_MESSAGE =
  "A .gitignore or .ignore rule matches this tracked file, so Biome does not check it. Fix: change the rule so that it no longer matches the file, or remove the file from git if it does not belong there. Not a fix: excluding the file or turning Biome off.";

function findHiddenFiles(cwd, targets) {
  if (!readsIgnoreFiles(cwd)) return [];
  const hidden = [".gitignore", ".ignore"].flatMap((name) => listIgnoredTrackedFiles(cwd, name));
  return [...new Set(hidden)]
    .filter((file) => BIOME_PATTERN.test(file))
    .filter((file) => targets.includes(".") || targets.includes(file))
    .map((file) => ({ tool: "biome", file, code: "ignored-file", message: HIDDEN_FILE_MESSAGE }));
}

function runBiome(cwd, targets, inv, env) {
  return withLayeredConfig(cwd, inv, (configPath) =>
    runScanner({
      tool: "biome",
      command: [
        ...inv.cmd,
        "check",
        "--reporter=json",
        "--no-errors-on-unmatched",
        `--config-path=${configPath}`,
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
    }),
  )
    .filter(({ file }) => !LOCKFILE_PATTERN.test(file))
    .map((finding) =>
      finding.code === "format"
        ? { ...finding, message: describeFormatFix(finding.file) }
        : finding,
    );
}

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
const LOADED_AS_CONFIG = String.raw`(?:^|\/)(?:\.?biome|biome-(?:complexity|strict))\.jsonc?$`;
export const BIOME_PATTERN = new RegExp(
  String.raw`(?i:${JS_TS_PATTERN.source}|\.(?:css|html?|jsonc?|ya?ml)$)(?<!${LOADED_AS_CONFIG}|${LOCKFILE_PATTERN.source})`,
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
    emptyMessage: "No JS, TS, CSS, HTML, JSON or YAML files found",
    resolveFullTargets: (matchingFiles) =>
      includePlugins ? ["."] : matchingFiles.filter((p) => !p.startsWith("plugins/")),
    scanDir: (cwd, targets, _judged, base) => {
      if (targets.length === 0) return [];
      const findings = runBiome(cwd, targets, resolveBiomeInvocation(standardsDir, env), env);
      return base ? findings : [...findings, ...findHiddenFiles(cwd, targets)];
    },
  });
}
