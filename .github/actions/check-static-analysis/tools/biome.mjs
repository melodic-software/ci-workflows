import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseBiomeJsonFindings } from "#automation-core/checks";
import { shellQuote } from "#scripts/merge-action-options";

import { collectChangedMatching, runConfiguredFileScopedRatchet } from "./file-scoped.mjs";
import { JS_TS_PATTERN, LOCKFILE_PATTERN, listIgnoredTrackedFiles } from "./git-snapshots.mjs";
import { parseJsonConfig } from "./json-config.mjs";
import { assertValidJsonPayload, resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import { installTouchedPackageDependencies, removeDependencyLinks } from "./package-deps.mjs";

const PINNED_BIOME_VERSION = "2.6.11";
export const BIOME = {
  binary: "biome",
  npmPackage: "@biomejs/biome",
  version: PINNED_BIOME_VERSION,
};

const EXTENDS_A_FILE = /^\.|\.jsonc?$/u;

function extendLiveRules(rootDir, standardsDir, repositoryFile) {
  const synced = path.join(rootDir, ".github", "standards", path.sep);
  const components = path.join(standardsDir, "components", path.sep);
  const findLive = (file) => {
    const live = path.join(components, path.relative(synced, file));
    return file.startsWith(synced) && fs.existsSync(live) ? live : undefined;
  };
  const config = parseOrEmpty(fs.readFileSync(repositoryFile, "utf8"));
  const extended = [config.extends ?? []]
    .flat()
    .map((entry) => (EXTENDS_A_FILE.test(entry) ? path.resolve(rootDir, entry) : entry));
  return extended.some(findLive)
    ? { ...config, extends: extended.map((file) => findLive(file) ?? file) }
    : undefined;
}

export function resolveBiomeInvocation(rootDir, standardsDir, env) {
  const cmd = resolveTrustedNpmBinary(BIOME, env);
  const standardsFile = (...parts) => (standardsDir ? path.join(standardsDir, ...parts) : "");
  const rules = standardsFile("components", "biome", "biome.json");
  const complexity = standardsFile("components", "biome", "biome-complexity.json");
  const repositoryFile =
    ["biome.json", "biome.jsonc"]
      .map((name) => path.join(rootDir, name))
      .find((p) => fs.existsSync(p)) ?? "";
  const configPaths = [rules, repositoryFile, complexity].filter((p) => p && fs.existsSync(p));
  const liveRepositoryConfig =
    repositoryFile && standardsDir
      ? extendLiveRules(rootDir, standardsDir, repositoryFile)
      : undefined;
  return { cmd, configPaths, repositoryFile, liveRepositoryConfig };
}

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

const readsIgnoreFiles = (cwd) => fs.existsSync(path.join(cwd, ".gitignore"));

const LIVE_REPOSITORY_FILE = "biome-repository.jsonc";

const allowOwnCatchAll = (repositoryFile) => ({
  includes: [path.basename(repositoryFile)],
  linter: { rules: { suspicious: { noBiomeFirstException: "off" } } },
});

/**
 * @template T
 * @param {string} cwd
 * @param {{ readonly configPaths: readonly string[]; readonly repositoryFile: string; readonly liveRepositoryConfig?: object }} invocation
 * @param {(configPath: string) => T} run
 * @returns {T}
 */
export function withLayeredConfig(cwd, invocation, run) {
  const { configPaths, repositoryFile, liveRepositoryConfig } = invocation;
  const configDir = fs.mkdtempSync(path.join(cwd, relativeGitDir(cwd), "sa-biome-cfg-"));
  try {
    const config = path.join(configDir, "biome.json");
    const liveRepositoryFile = path.join(configDir, LIVE_REPOSITORY_FILE);
    if (liveRepositoryConfig) {
      fs.writeFileSync(liveRepositoryFile, JSON.stringify(liveRepositoryConfig));
    }
    const layers = {
      root: true,
      extends: configPaths.map((file) =>
        liveRepositoryConfig && file === repositoryFile ? liveRepositoryFile : file,
      ),
      vcs: { enabled: true, clientKind: "git", useIgnoreFile: readsIgnoreFiles(cwd) },
      overrides: repositoryFile ? [allowOwnCatchAll(repositoryFile)] : [],
    };
    fs.writeFileSync(config, JSON.stringify(layers));
    return run(path.relative(cwd, config));
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

const EXTEND_LIVE_RULES = [
  String.raw`sed -e 's|"\(\./\)\{0,1\}\.github/standards/|"'"$STANDARDS_DIR"'/components/|g'`,
  String.raw`-e 's|"\./|"'"$PWD"'/|g'`,
].join(" ");

function describeFormatFix(cwd, invocation, file) {
  const { configPaths, repositoryFile, liveRepositoryConfig, standardsDir } = invocation;
  const layers = configPaths.map((config) => {
    if (liveRepositoryConfig && config === repositoryFile) return `./${LIVE_REPOSITORY_FILE}`;
    return standardsDir && config.startsWith(standardsDir + path.sep)
      ? `$STANDARDS_DIR/${path.relative(standardsDir, config)}`
      : `$PWD/${path.relative(cwd, config)}`;
  });
  const content = JSON.stringify(JSON.stringify({ root: true, extends: layers }));
  const command = [
    'config="$(git rev-parse --git-dir)/biome-layers.json"',
    ...(liveRepositoryConfig
      ? [
          `${EXTEND_LIVE_RULES} ${path.basename(repositoryFile)} >"$(dirname "$config")/${LIVE_REPOSITORY_FILE}"`,
        ]
      : []),
    `echo ${content} >"$config"`,
    `biome format --write --config-path="$config" -- ${shellQuote(file)}`,
  ].join(" && ");
  return `File is not formatted. Fix: run \`${command}\` with Biome ${PINNED_BIOME_VERSION} on PATH and STANDARDS_DIR set to a checkout of melodic-software/standards.`;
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
        ? { ...finding, message: describeFormatFix(cwd, inv, finding.file) }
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
  String.raw`(?:${JS_TS_PATTERN.source}|\.(?:css|html?|jsonc?)$)(?<!${LOADED_AS_CONFIG}|${LOCKFILE_PATTERN.source})`,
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
    emptyMessage: "No JS, TS, CSS, HTML or JSON files found",
    resolveFullTargets: (matchingFiles) =>
      includePlugins ? ["."] : matchingFiles.filter((p) => !p.startsWith("plugins/")),
    scanDir: (cwd, targets, _judged, base) => {
      if (targets.length === 0) return [];
      const invocation = resolveBiomeInvocation(cwd, standardsDir, env);
      const findings = runBiome(cwd, targets, { ...invocation, standardsDir }, env);
      return base ? findings : [...findings, ...findHiddenFiles(cwd, targets)];
    },
  });
}
