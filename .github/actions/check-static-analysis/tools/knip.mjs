/**
 * Knip JS/TS dead-code static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseKnipJsonFindings,
} from "#automation-core/checks";

import { warn } from "./baseline.mjs";
import {
  BASE_FILE_UNREADABLE,
  isSameContent,
  JS_TS_PATTERN,
  listIgnoredTrackedFiles,
  readBaseFile,
  repoPrefix,
  withBaseTree,
} from "./git-snapshots.mjs";
import {
  assertValidJsonPayload,
  resolveTrustedNpmBinary,
  runScanner,
} from "./npm-provisioner.mjs";
import {
  installRootPackageDependencies,
  removeDependencyLinks,
} from "./package-deps.mjs";

const PINNED_KNIP_VERSION = "6.57.0";
const UNUSED_FILE_MESSAGE =
  'knip finds nothing that uses this file. Fix: delete it. If a workflow, a shell script or a computed path uses it, name it in "entry" of the knip configuration instead. Not a fix: naming a file there that nothing uses.';

/** The files knip reads as its configuration. */
const KNIP_CONFIG_FILES = [
  "knip.json",
  "knip.jsonc",
  ".knip.json",
  ".knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.config.ts",
  "knip.config.js",
];
const CODE_CONFIG_PATTERN = /\.[jt]s$/u;
/** Type-only imports and re-exports, which load nothing when the configuration runs. */
const TYPE_ONLY_PATTERN =
  /\b(?:import|export)\s+type\s+[^;"'`]*?\bfrom\s*(["'`])[^"'`\n]*\1/gu;
/** Imports of Node's own modules, which the change can't edit. */
const BUILTIN_IMPORT_PATTERN =
  /\bimport\s+(?:[\w$*{},\s]+?\s+from\s*)?(["'])node:[\w/]+\1/gu;
/** Anything else that loads a module. A word in a comment or string also counts. */
const MODULE_LOAD_PATTERN = /\b(?:import|require)\b|\bfrom\s*["'`]/u;

function parseManifest(content) {
  return JSON.parse(content.toString().replace(/^\uFEFF/u, ""));
}

/**
 * One field of a `package.json`, serialized for comparison: `undefined` when the file is
 * absent or has no such field, and `null` when it is not valid JSON.
 * @param {Buffer | null} content
 * @param {"knip" | "type"} name
 * @returns {string | undefined | null}
 */
function packageField(content, name) {
  if (content === null) return undefined;
  try {
    const pkg = parseManifest(content);
    return JSON.stringify(
      pkg && typeof pkg === "object" ? pkg[name] : undefined,
    );
  } catch {
    return null;
  }
}

/** Marks a path that exists in the working tree but is not a regular file. */
const NOT_A_REGULAR_FILE = Symbol("not a regular file");
const DIRECTORY = Symbol("directory");

/**
 * The bytes of `relPath` under `rootDir` as knip would read them, `null` when it is absent,
 * {@link DIRECTORY}, or {@link NOT_A_REGULAR_FILE} for anything else.
 * @param {string} rootDir
 * @param {string} relPath
 * @returns {Buffer | null | typeof DIRECTORY | typeof NOT_A_REGULAR_FILE}
 */
function workingFile(rootDir, relPath) {
  const abs = path.join(rootDir, relPath);
  let stats;
  try {
    stats = fs.lstatSync(abs);
  } catch {
    return null;
  }
  if (stats.isDirectory()) return DIRECTORY;
  return stats.isFile() ? fs.readFileSync(abs) : NOT_A_REGULAR_FILE;
}

/**
 * Whether a symbolic link leads to `rootDir` from the repository root, so that its files
 * are not the ones the base branch has under the same path.
 * @param {string} rootDir
 * @param {string} prefix
 * @returns {boolean}
 */
function isReachedThroughLink(rootDir, prefix) {
  const depth = prefix.split("/").length - 1;
  const top = path.resolve(rootDir, "../".repeat(depth));
  return (
    path.resolve(top, prefix) !== path.resolve(rootDir) ||
    fs.lstatSync(top).isSymbolicLink()
  );
}

/**
 * Whether a JavaScript or TypeScript knip configuration loads any module other than one of
 * Node's own. Such a module could differ from the base branch, here or in the installed
 * packages, without the configuration file itself changing.
 * @param {readonly { name: string; head: unknown }[]} configs
 * @returns {boolean}
 */
function loadsModules(configs) {
  return configs.some(
    ({ name, head }) =>
      CODE_CONFIG_PATTERN.test(name) &&
      head instanceof Buffer &&
      MODULE_LOAD_PATTERN.test(
        head
          .toString()
          .replace(TYPE_ONLY_PATTERN, " ")
          .replace(BUILTIN_IMPORT_PATTERN, " "),
      ),
  );
}

/**
 * Compares the working tree, not the diff, so that renames, untracked files and other
 * letter cases are all seen.
 */
export function compareKnipConfig(rootDir, snapshot) {
  const refuse = (refusal) => ({ edited: [], refusal });
  const baseRef = snapshot.resolvedBaseRef;
  if (!baseRef) {
    return snapshot.baseRef
      ? refuse("the base branch reference could not be resolved")
      : { edited: [] };
  }
  const prefix = repoPrefix(rootDir);
  if (prefix === null)
    return refuse("the knip root could not be located in the repository");
  if (isReachedThroughLink(rootDir, prefix))
    return refuse("the knip root is reached through a symbolic link");
  const read = (name) => ({
    name,
    head: workingFile(rootDir, name),
    base: readBaseFile(rootDir, baseRef, `${prefix}${name}`),
  });
  const configs = KNIP_CONFIG_FILES.map(read);
  const pkg = read("package.json");
  if ([...configs, pkg].some(({ base }) => base === BASE_FILE_UNREADABLE)) {
    return refuse(
      "the base branch's knip configuration could not be read as regular files",
    );
  }
  const differing = configs.filter(
    ({ head, base }) => !isSameContent(head, base),
  );
  const unjudged = differing.filter(
    ({ name, head }) =>
      CODE_CONFIG_PATTERN.test(name) ||
      head === NOT_A_REGULAR_FILE ||
      head === DIRECTORY,
  );
  if (unjudged.length > 0) {
    return refuse(
      `this change edits ${unjudged.map(({ name }) => name).join(", ")}`,
    );
  }
  if (pkg.head === NOT_A_REGULAR_FILE || pkg.head === DIRECTORY)
    return refuse("package.json is not a regular file");
  const headField = packageField(pkg.head, "knip");
  const baseField = packageField(pkg.base, "knip");
  if (headField === null || baseField === null)
    return refuse("package.json is not valid JSON here or on the base branch");
  const edited = differing.map(({ name }) => name);
  if (headField !== baseField) edited.push("the knip field of package.json");
  const usesCode = configs.some(
    ({ name, head: content }) =>
      content !== null && CODE_CONFIG_PATTERN.test(name),
  );
  if (!usesCode) return { edited };
  if (packageField(pkg.head, "type") !== packageField(pkg.base, "type"))
    return refuse("this change edits the type field of package.json");
  return loadsModules(configs)
    ? refuse("the knip configuration imports modules, so it is not run")
    : { edited };
}

/**
 * Return true when `rootDir` declares an explicit Knip configuration.
 * @param {string} rootDir
 * @returns {boolean}
 */
function hasExplicitKnipConfig(rootDir) {
  if (
    KNIP_CONFIG_FILES.some((name) => fs.existsSync(path.join(rootDir, name)))
  ) {
    return true;
  }
  const pkgPath = path.join(rootDir, "package.json");
  return (
    fs.existsSync(pkgPath) &&
    typeof packageField(fs.readFileSync(pkgPath), "knip") === "string"
  );
}

/**
 * Execute trusted `knip --reporter json` in `cwd`, failing closed on execution/parse errors.
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 */
function runKnip(cwd, env) {
  const cmd = resolveTrustedNpmBinary(
    "knip",
    `knip@${PINNED_KNIP_VERSION}`,
    env,
  );
  return runScanner({
    tool: "knip",
    command: [...cmd, "--reporter", "json", "--no-config-hints"],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout }) => {
      assertValidJsonPayload("knip", stdout, "object");
      return parseKnipJsonFindings(stdout, cwd).map((finding) =>
        finding.code === "files"
          ? { ...finding, message: UNUSED_FILE_MESSAGE }
          : finding,
      );
    },
  });
}

function reportIgnoredSource(ctx) {
  const ignored = listIgnoredTrackedFiles(ctx.rootDir).filter((file) =>
    JS_TS_PATTERN.test(file),
  );
  if (ignored.length === 0) return;
  const problem = `a .gitignore rule matches ${String(ignored.length)} tracked file(s), and knip leaves out what .gitignore matches: ${ignored.slice(0, 5).join(", ")}. Fix: change the rule so that it no longer matches them, or remove the files from git if they don't belong there`;
  const isFromThisChange = (ctx.snapshot.changedAll ?? []).some(
    (file) =>
      path.posix.basename(file) === ".gitignore" || ignored.includes(file),
  );
  if (isFromThisChange) throw new Error(problem);
  warn(ctx, `knip: ${problem}`);
}

function linkInstalledPackages(installedDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(installedDir, { withFileTypes: true })) {
    const installed = path.join(installedDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(installed), target);
    } else if (entry.name.startsWith("@")) {
      linkInstalledPackages(installed, target);
    } else {
      fs.symlinkSync(installed, target);
    }
  }
}

function copyKnipConfig(rootDir, baseDir) {
  for (const name of KNIP_CONFIG_FILES) {
    const head = path.join(rootDir, name);
    fs.rmSync(path.join(baseDir, name), { force: true });
    if (fs.existsSync(head)) fs.copyFileSync(head, path.join(baseDir, name));
  }
  const [headManifest, baseManifest] = [rootDir, baseDir].map((dir) =>
    parseManifest(fs.readFileSync(path.join(dir, "package.json"))),
  );
  fs.writeFileSync(
    path.join(baseDir, "package.json"),
    JSON.stringify({ ...baseManifest, knip: headManifest.knip }),
  );
}

function scanBaseTree(rootDir, snapshot, isConfigEdited, env) {
  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  const manifests = snapshot.listBaseTreeFiles((p) =>
    /(?:^|\/)package\.json$/u.test(p),
  );
  if (!manifests.includes("package.json")) return [];
  return withBaseTree(rootDir, diffBaseRef, (baseDir) => {
    for (const manifest of manifests) {
      const modules = path.join(path.dirname(manifest), "node_modules");
      const installedDir = path.join(rootDir, modules);
      const baseModules = path.join(baseDir, modules);
      if (fs.existsSync(installedDir) && !fs.existsSync(baseModules)) {
        linkInstalledPackages(installedDir, baseModules);
      }
    }
    if (isConfigEdited) copyKnipConfig(rootDir, baseDir);
    return runKnip(baseDir, env);
  });
}

function trustedInstallBase(snapshot, env) {
  const branch = env.GITHUB_REF_NAME ?? "";
  const defaultBranch =
    env.GITHUB_EVENT_NAME === "schedule"
      ? branch
      : (env.STATIC_ANALYSIS_DEFAULT_BRANCH ?? "");
  return snapshot.resolvedBaseRef
    ? { ref: snapshot.resolvedBaseRef, branch: snapshot.baseRef, defaultBranch }
    : { ref: "HEAD", branch, defaultBranch };
}

/**
 * Run Knip dead-code ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkKnip(ctx) {
  const { rootDir, env, mode, maxFindings, snapshot } = ctx;
  const pkgPath = path.join(rootDir, "package.json");
  const jsFiles = snapshot.repoFiles.filter((p) => JS_TS_PATTERN.test(p));
  if (!fs.existsSync(pkgPath) || jsFiles.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason: "No package.json with JS/TS source files found",
    });
  }
  const { edited, refusal } = compareKnipConfig(rootDir, snapshot);
  if (refusal !== undefined) {
    warn(ctx, `knip: skipped: ${refusal}`);
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason: refusal,
    });
  }
  const configured = hasExplicitKnipConfig(rootDir);
  if (!configured && mode === "auto" && maxFindings === undefined) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
    });
  }
  reportIgnoredSource(ctx);
  if (edited.length > 0) {
    warn(
      ctx,
      `knip: ${edited.join(", ")} differs from the base branch, so knip uses the version of this change. Review what it leaves out`,
    );
  }
  const { links } = installRootPackageDependencies(
    rootDir,
    trustedInstallBase(snapshot, env),
    env,
    { log: ctx.log },
  );
  try {
    const findings = runKnip(rootDir, env);
    const baseFindings =
      mode === "auto" && snapshot.resolvedBaseRef
        ? snapshot.atCurrentPaths(
            scanBaseTree(rootDir, snapshot, edited.length > 0, env),
          )
        : undefined;
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings,
      ...(baseFindings === undefined ? {} : { baseFindings }),
      ...(maxFindings === undefined ? {} : { maxFindings }),
      mode,
    });
  } finally {
    removeDependencyLinks(links);
  }
}
