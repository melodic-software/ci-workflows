/**
 * Knip JS/TS dead-code static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import {
  evaluateStaticAnalysisRatchet,
  parseKnipJsonFindings,
} from "#automation-core/checks";

import {
  findingKey,
  judgeWithOwnAndBaseConfig,
  withFilesReplaced,
} from "./base-config.mjs";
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
  'knip finds nothing that uses this file. Fix: delete it. If a workflow, a shell script or a computed path uses it, name its path, without wildcards, in "entry" of the knip configuration instead. Not a fix: naming a file there that nothing uses.';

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

const JSON_STRING = String.raw`("(?:\\.|[^"\\])*")`;
const COMMENTS_PATTERN = new RegExp(
  String.raw`${JSON_STRING}|\/\/[^\n]*|\/\*[\s\S]*?\*\/`,
  "gu",
);
const TRAILING_COMMAS_PATTERN = new RegExp(
  String.raw`${JSON_STRING}|,(?=\s*[}\]])`,
  "gu",
);

function parseJsonConfig(content) {
  return parseManifest(
    content
      .toString()
      .replace(COMMENTS_PATTERN, "$1")
      .replace(TRAILING_COMMAS_PATTERN, "$1"),
  );
}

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
 * @param {readonly { name: string; content: unknown }[]} configs
 * @returns {boolean}
 */
function loadsModules(configs) {
  return configs.some(
    ({ name, content }) =>
      CODE_CONFIG_PATTERN.test(name) &&
      content instanceof Buffer &&
      MODULE_LOAD_PATTERN.test(
        content
          .toString()
          .replace(TYPE_ONLY_PATTERN, " ")
          .replace(BUILTIN_IMPORT_PATTERN, " "),
      ),
  );
}

const USE_JSON_CONFIG =
  "Fix: delete the code configuration and write its settings to knip.json";
const listNames = (files) => files.map(({ name }) => name).join(", ");

function withKnipField(manifest, field) {
  const knip = field ? JSON.parse(field) : undefined;
  return `${JSON.stringify({ ...parseManifest(manifest), knip }, null, 2)}\n`;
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
      ? refuse(
          `the base branch ${snapshot.baseRef} is not in this clone. Fix: fetch it, then run again`,
        )
      : { edited: [] };
  }
  const prefix = repoPrefix(rootDir);
  if (prefix === null)
    return refuse(
      "git cannot tell where the checked folder is in the repository. Fix: run the check in a git checkout",
    );
  if (isReachedThroughLink(rootDir, prefix))
    return refuse(
      "the checked folder is reached through a symbolic link. Fix: pass its real path",
    );
  const read = (name) => ({
    name,
    head: workingFile(rootDir, name),
    base: readBaseFile(rootDir, baseRef, `${prefix}${name}`),
  });
  const configs = KNIP_CONFIG_FILES.map(read);
  const pkg = read("package.json");
  const differing = configs.filter(
    ({ head, base }) => !isSameContent(head, base),
  );
  const irregular = [...differing, pkg].filter(
    ({ head }) => head === NOT_A_REGULAR_FILE || head === DIRECTORY,
  );
  if (irregular.length > 0) {
    return refuse(
      `${listNames(irregular)} is not a regular file. Fix: commit it as one`,
    );
  }
  const editedCode = differing.filter(
    ({ name, head }) => CODE_CONFIG_PATTERN.test(name) && head !== null,
  );
  if (editedCode.length > 0) {
    return refuse(
      `this change edits ${listNames(editedCode)}, and knip would run that code to judge the change it is part of. ${USE_JSON_CONFIG}`,
    );
  }
  const headField = packageField(pkg.head, "knip");
  if (headField === null)
    return refuse("package.json is not valid JSON. Fix: correct it");
  const usesCode = configs.some(
    ({ name, head }) => head !== null && CODE_CONFIG_PATTERN.test(name),
  );
  if (
    usesCode &&
    packageField(pkg.head, "type") !== packageField(pkg.base, "type")
  ) {
    return refuse(
      `this change edits the type field of package.json, which decides how the code of the knip configuration loads. ${USE_JSON_CONFIG}`,
    );
  }
  if (
    loadsModules(configs.map(({ name, head }) => ({ name, content: head })))
  ) {
    return refuse(
      `the knip configuration imports modules, and an edit of those would go unseen. ${USE_JSON_CONFIG}`,
    );
  }
  const edited = differing.map(({ name, base }) => ({
    file: name,
    name,
    content: base,
  }));
  const baseField = packageField(pkg.base, "knip");
  if (headField !== baseField) {
    edited.push({
      file: "package.json",
      name: "the knip field of package.json",
      content: withKnipField(pkg.head, baseField),
    });
  }
  const cannotCompare =
    baseField === null ||
    [...configs, pkg].some(({ base }) => base === BASE_FILE_UNREADABLE) ||
    loadsModules(differing.map(({ name, base }) => ({ name, content: base })));
  return { edited, cannotCompare };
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

const isActive = ({ rootDir, mode, maxFindings }) =>
  mode !== "auto" ||
  maxFindings !== undefined ||
  hasExplicitKnipConfig(rootDir);

function judgeTree(judged, isConfigEdited) {
  const { rootDir, env, mode, maxFindings, snapshot } = judged;
  if (!isActive(judged)) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
    });
  }
  const findings = runKnip(rootDir, env).filter(
    (item) => !judged.clearedByNamedEntries?.has(findingKey(item)),
  );
  const baseFindings =
    mode === "auto" && snapshot.resolvedBaseRef
      ? snapshot.atCurrentPaths(
          scanBaseTree(rootDir, snapshot, isConfigEdited, env),
        )
      : undefined;
  return evaluateStaticAnalysisRatchet({
    tool: "knip",
    findings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}

const isWildcardEntry = (entry) => /[*?[(!]/u.test(entry);

function withoutNamedEntries({ entry, workspaces, ...config }) {
  return {
    ...config,
    ...(entry === undefined
      ? {}
      : { entry: [entry].flat().filter(isWildcardEntry) }),
    ...(workspaces === undefined
      ? {}
      : {
          workspaces: Object.fromEntries(
            Object.entries(workspaces).map(([name, workspace]) => [
              name,
              withoutNamedEntries(workspace),
            ]),
          ),
        }),
  };
}

function findClearedByNamedEntries(rootDir, env, own) {
  const contents = KNIP_CONFIG_FILES.flatMap((file) => {
    const content = workingFile(rootDir, file);
    return content instanceof Buffer && !CODE_CONFIG_PATTERN.test(file)
      ? [
          {
            file,
            content: JSON.stringify(
              withoutNamedEntries(parseJsonConfig(content)),
            ),
          },
        ]
      : [];
  });
  const manifest = workingFile(rootDir, "package.json");
  const field = packageField(manifest, "knip");
  if (field) {
    contents.push({
      file: "package.json",
      content: withKnipField(
        manifest,
        JSON.stringify(withoutNamedEntries(JSON.parse(field))),
      ),
    });
  }
  if (contents.length === 0) return new Set();
  const remaining = new Set(
    [...own.blockingFindings, ...own.advisoryFindings].map(findingKey),
  );
  return new Set(
    withFilesReplaced(rootDir, contents, () => runKnip(rootDir, env))
      .map(findingKey)
      .filter((key) => !remaining.has(key)),
  );
}

/**
 * Run Knip dead-code ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkKnip(ctx) {
  const { rootDir, env, mode, snapshot } = ctx;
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
  const { edited, cannotCompare, refusal } = compareKnipConfig(
    rootDir,
    snapshot,
  );
  if (refusal !== undefined) {
    throw new Error(
      `${refusal}. Not a fix: leaving the knip configuration out, or turning knip off`,
    );
  }
  const isConfigEdited = edited.length > 0;
  const judge = (judged) => judgeTree(judged, isConfigEdited);
  if (!isConfigEdited && !isActive(ctx)) return judge(ctx);
  reportIgnoredSource(ctx);
  const { links } = installRootPackageDependencies(
    rootDir,
    trustedInstallBase(snapshot, env),
    env,
    { log: ctx.log },
  );
  try {
    if (cannotCompare) {
      warn(
        ctx,
        `knip: the configuration on ${snapshot.baseRef} cannot be used, so only the configuration of this change applies until a corrected one merges`,
      );
      return judge(ctx);
    }
    const configuration = {
      changedConfig: edited,
      scanBase: (baseDir) => runKnip(baseDir, env),
      readChange: (own) => ({
        clearedByNamedEntries: findClearedByNamedEntries(rootDir, env, own),
      }),
    };
    return judgeWithOwnAndBaseConfig(ctx, configuration, judge);
  } finally {
    removeDependencyLinks(links);
  }
}
