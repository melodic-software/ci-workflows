/**
 * Knip JS/TS dead-code static-analysis adapter for `check-static-analysis`.
 */

import fs from "node:fs";
import path from "node:path";

import { evaluateStaticAnalysisRatchet, parseKnipJsonFindings } from "#automation-core/checks";

import { findingKey, judgeWithOwnAndBaseConfig, withFilesReplaced } from "./base-config.mjs";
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
import { parseJsonConfig, parseManifest } from "./json-config.mjs";
import { createExplainer, TO_CHECK_THEM } from "./knip-explanations.mjs";
import { withInheritedConfig } from "./knip-inherited-config.mjs";
import {
  CODE_CONFIG_PATTERN,
  findConfigFolder,
  findOwningRoot,
  KNIP_CONFIG_FILES,
  listPackageRoots,
  withEnclosingFolders,
} from "./knip-package-roots.mjs";
import { assertValidJsonPayload, resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import { installRootPackageDependencies, removeDependencyLinks } from "./package-deps.mjs";
import { mayDeclareDependencies } from "./package-policy.mjs";

const PINNED_KNIP_VERSION = "6.57.0";
export const KNIP = { binary: "knip", npmPackage: "knip", version: PINNED_KNIP_VERSION };

/** Type-only imports and re-exports, which load nothing when the configuration runs. */
const TYPE_ONLY_PATTERN = /\b(?:import|export)\s+type\s+[^;"'`]*?\bfrom\s*(["'`])[^"'`\n]*\1/gu;
/** Imports of Node's own modules, which the change can't edit. */
const BUILTIN_IMPORT_PATTERN = /\bimport\s+(?:[\w$*{},\s]+?\s+from\s*)?(["'])node:[\w/]+\1/gu;
/** Anything else that loads a module. A word in a comment or string also counts. */
const MODULE_LOAD_PATTERN = /\b(?:import|require)\b|\bfrom\s*["'`]/u;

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
    return JSON.stringify(pkg && typeof pkg === "object" ? pkg[name] : undefined);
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
  return path.resolve(top, prefix) !== path.resolve(rootDir) || fs.lstatSync(top).isSymbolicLink();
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
        content.toString().replace(TYPE_ONLY_PATTERN, " ").replace(BUILTIN_IMPORT_PATTERN, " "),
      ),
  );
}

const USE_JSON_CONFIG = "Fix: delete the code configuration and write its settings to knip.json";
const listNames = (files) => files.map(({ name }) => name).join(", ");

function withKnipField(manifest, field) {
  const knip = field ? JSON.parse(field) : undefined;
  return `${JSON.stringify({ ...parseManifest(manifest), knip }, null, 2)}\n`;
}

function restoreKnipField(pkg, baseField, configs) {
  const name = "the knip field of package.json";
  if (pkg.head !== null) {
    return [{ file: "package.json", name, content: withKnipField(pkg.head, baseField) }];
  }
  const isOnlyConfig = baseField && configs.every(({ base }) => base === null);
  return isOnlyConfig ? [{ file: "knip.json", name, content: baseField }] : [];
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
    return refuse("the checked folder is reached through a symbolic link. Fix: pass its real path");
  const read = (name) => ({
    name,
    head: workingFile(rootDir, name),
    base: readBaseFile(rootDir, baseRef, `${prefix}${name}`),
  });
  const configs = KNIP_CONFIG_FILES.map(read);
  const pkg = read("package.json");
  const differing = configs.filter(({ head, base }) => !isSameContent(head, base));
  const irregular = [...differing, pkg].filter(
    ({ head }) => head === NOT_A_REGULAR_FILE || head === DIRECTORY,
  );
  if (irregular.length > 0) {
    return refuse(`${listNames(irregular)} is not a regular file. Fix: commit it as one`);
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
  if (headField === null) return refuse("package.json is not valid JSON. Fix: correct it");
  const usesCode = configs.some(
    ({ name, head }) => head !== null && CODE_CONFIG_PATTERN.test(name),
  );
  if (usesCode && packageField(pkg.head, "type") !== packageField(pkg.base, "type")) {
    return refuse(
      `this change edits the type field of package.json, which decides how the code of the knip configuration loads. ${USE_JSON_CONFIG}`,
    );
  }
  if (loadsModules(configs.map(({ name, head }) => ({ name, content: head })))) {
    return refuse(
      `the knip configuration imports modules, and an edit of those would go unseen. ${USE_JSON_CONFIG}`,
    );
  }
  const baseField = packageField(pkg.base, "knip");
  const edited = differing.map(({ name, base }) => ({
    file: name,
    name,
    content: base,
  }));
  if (headField !== baseField) edited.push(...restoreKnipField(pkg, baseField, configs));
  const cannotCompare =
    baseField === null ||
    [...configs, pkg].some(({ base }) => base === BASE_FILE_UNREADABLE) ||
    loadsModules(differing.map(({ name, base }) => ({ name, content: base })));
  return { edited, cannotCompare };
}

function listFormerRoots(rootDir, snapshot, roots) {
  const { resolvedBaseRef: baseRef, repoFiles } = snapshot;
  if (!baseRef) return [];
  const prefix = repoPrefix(rootDir) ?? "";
  const baseConfigs = new Set(
    snapshot.listBaseTreeFiles((file) => KNIP_CONFIG_FILES.includes(path.posix.basename(file))),
  );
  return repoFiles
    .filter((file) => path.posix.basename(file) === "package.json")
    .map((file) => path.posix.dirname(file))
    .filter((folder) => !roots.includes(folder))
    .filter(
      (folder) =>
        KNIP_CONFIG_FILES.some((name) => baseConfigs.has(path.posix.join(folder, name))) ||
        packageField(
          readBaseFile(rootDir, baseRef, `${prefix}${path.posix.join(folder, "package.json")}`),
          "knip",
        ),
    );
}

function compareKnipConfigs(rootDir, snapshot, roots) {
  const formerRoots = listFormerRoots(rootDir, snapshot, roots);
  const folders = [...new Set([...roots.flatMap(withEnclosingFolders), ...formerRoots])];
  const comparisons = folders.map((folder) => {
    const { edited, cannotCompare, refusal } = compareKnipConfig(
      path.join(rootDir, folder),
      snapshot,
    );
    if (refusal !== undefined) {
      const place = folder === "." ? "" : `in ${folder}: `;
      throw new Error(
        `${place}${refusal}. Not a fix: leaving the knip configuration out, or turning knip off`,
      );
    }
    const atRoot = edited.map(({ file, name, content }) => {
      const rootFile = path.posix.join(folder, file);
      const rootName = name.replace(/\S+$/u, (last) => path.posix.join(folder, last));
      return { file: rootFile, name: rootName, content };
    });
    return { edited: atRoot, cannotCompare };
  });
  return {
    edited: comparisons.flatMap(({ edited }) => edited),
    cannotCompare: comparisons.some(({ cannotCompare }) => cannotCompare),
  };
}

function assertNothingSkipped(stderr) {
  const skipped = /Skipping workspace .*/u.exec(stderr)?.[0];
  if (skipped === undefined) return;
  throw new Error(
    `knip left a package out: ${skipped}. Fix: correct that package.json. Not a fix: turning knip off`,
  );
}

function runKnip(cwd, env, configArgs) {
  const cmd = resolveTrustedNpmBinary(KNIP, env);
  return runScanner({
    tool: "knip",
    command: [
      ...cmd,
      "--reporter",
      "json",
      "--no-config-hints",
      "--no-suppressions",
      ...configArgs,
    ],
    cwd,
    env: {
      ...env,
      KNIP_DISABLE_RAW_TRANSFER: env.KNIP_DISABLE_RAW_TRANSFER ?? "1",
    },
    findingsExitCodes: [1],
    parse: ({ stdout, stderr }) => {
      assertNothingSkipped(stderr);
      assertValidJsonPayload("knip", stdout, "object", stderr);
      return parseKnipJsonFindings(stdout, cwd);
    },
  });
}

function runKnipInPackages(rootDir, roots, env) {
  return roots.flatMap((root) =>
    withInheritedConfig(rootDir, root, (configArgs) =>
      runKnip(path.join(rootDir, root), env, configArgs),
    )
      .map((finding) => ({ ...finding, file: path.posix.join(root, finding.file) }))
      .filter(({ file }) => findOwningRoot(roots, file) === root),
  );
}

function reportIgnoredSource(ctx) {
  const ignored = listIgnoredTrackedFiles(ctx.rootDir).filter((file) => JS_TS_PATTERN.test(file));
  if (ignored.length === 0) return;
  const problem = `a .gitignore rule matches ${String(ignored.length)} tracked file(s), and knip leaves out what .gitignore matches: ${ignored.slice(0, 5).join(", ")}. Fix: change the rule so that it no longer matches them, or remove the files from git if they don't belong there`;
  const isFromThisChange = (ctx.snapshot.changedAll ?? []).some(
    (file) => path.posix.basename(file) === ".gitignore" || ignored.includes(file),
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

function copyKnipConfig(rootDir, baseDir, folder) {
  if (!fs.existsSync(path.join(baseDir, folder))) return;
  for (const name of KNIP_CONFIG_FILES) {
    const [head, base] = [rootDir, baseDir].map((dir) => path.join(dir, folder, name));
    fs.rmSync(base, { force: true });
    if (fs.existsSync(head)) fs.copyFileSync(head, base);
  }
  const manifests = [rootDir, baseDir].map((dir) => path.join(dir, folder, "package.json"));
  if (!manifests.every((manifest) => fs.existsSync(manifest))) return;
  const [head, base] = manifests.map((manifest) => parseManifest(fs.readFileSync(manifest)));
  fs.writeFileSync(manifests[1], JSON.stringify({ ...base, knip: head.knip }));
}

function replaceInvalidManifests(rootDir, baseDir, manifests) {
  for (const manifest of manifests) {
    const [head, base] = [rootDir, baseDir].map((dir) => path.join(dir, manifest));
    try {
      parseManifest(fs.readFileSync(base));
    } catch {
      fs.rmSync(base);
      if (fs.existsSync(head)) fs.copyFileSync(head, base);
    }
  }
}

function scanBaseTree(judged, isConfigEdited) {
  const { rootDir, env, snapshot } = judged;
  const diffBaseRef = snapshot.diffBaseRef ?? snapshot.resolvedBaseRef;
  const files = snapshot.listBaseTreeFiles(() => true);
  const manifests = files.filter((p) => /(?:^|\/)package\.json$/u.test(p));
  if (manifests.length === 0) return [];
  return withBaseTree(rootDir, diffBaseRef, (baseDir) => {
    for (const manifest of manifests) {
      const modules = path.join(path.dirname(manifest), "node_modules");
      const installedDir = path.join(rootDir, modules);
      const baseModules = path.join(baseDir, modules);
      if (fs.existsSync(installedDir) && !fs.existsSync(baseModules)) {
        linkInstalledPackages(installedDir, baseModules);
      }
    }
    replaceInvalidManifests(rootDir, baseDir, manifests);
    if (isConfigEdited) {
      const folders = [
        ...listPackageRoots(rootDir, snapshot.repoFiles),
        ...manifests.map((manifest) => path.posix.dirname(manifest)),
      ].flatMap(withEnclosingFolders);
      for (const folder of new Set(folders)) copyKnipConfig(rootDir, baseDir, folder);
    }
    return runKnipInPackages(baseDir, listActiveRoots({ ...judged, rootDir: baseDir }, files), env);
  });
}

function trustedInstallBase(snapshot, env) {
  const branch = env.GITHUB_REF_NAME ?? "";
  const defaultBranch =
    env.GITHUB_EVENT_NAME === "schedule" ? branch : (env.STATIC_ANALYSIS_DEFAULT_BRANCH ?? "");
  return snapshot.resolvedBaseRef
    ? { ref: snapshot.resolvedBaseRef, branch: snapshot.baseRef, defaultBranch }
    : { ref: "HEAD", branch, defaultBranch };
}

function listActiveRoots({ rootDir, mode, maxFindings, snapshot }, files = snapshot.repoFiles) {
  const roots = listPackageRoots(rootDir, files);
  return mode !== "auto" || maxFindings !== undefined
    ? roots
    : roots.filter((root) => findConfigFolder(rootDir, root) !== undefined);
}

function judgeTree(judged, isConfigEdited) {
  const { rootDir, env, mode, maxFindings, snapshot } = judged;
  const roots = listActiveRoots(judged);
  if (roots.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        "No explicit knip config (a knip config file or package.json#knip) or ratchet ceiling found",
    });
  }
  const findings = runKnipInPackages(rootDir, roots, env)
    .map(judged.explain)
    .filter((item) => !judged.clearedByNamedEntries?.has(findingKey(item)));
  const baseFindings =
    mode === "auto" && snapshot.resolvedBaseRef
      ? snapshot.atCurrentPaths(scanBaseTree(judged, isConfigEdited))
      : undefined;
  return evaluateStaticAnalysisRatchet({
    tool: "knip",
    findings,
    ...(baseFindings === undefined ? {} : { baseFindings }),
    ...(maxFindings === undefined ? {} : { maxFindings }),
    mode,
  });
}

const isWildcardEntry = (entry) => /[*?[(!]|\{[^}]*\.\.[^}]*\}/u.test(entry.replace(/!$/u, ""));

function withoutNamedEntries({ entry, workspaces, ...config }) {
  return {
    ...config,
    ...(entry === undefined ? {} : { entry: [entry].flat().filter(isWildcardEntry) }),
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

function withoutNamedEntriesIn(rootDir, folder) {
  const contents = KNIP_CONFIG_FILES.flatMap((name) => {
    const file = path.posix.join(folder, name);
    const content = workingFile(rootDir, file);
    return content instanceof Buffer && !CODE_CONFIG_PATTERN.test(file)
      ? [{ file, content: JSON.stringify(withoutNamedEntries(parseJsonConfig(content))) }]
      : [];
  });
  const file = path.posix.join(folder, "package.json");
  const manifest = workingFile(rootDir, file);
  const field = packageField(manifest, "knip");
  if (!field) return contents;
  const settings = JSON.stringify(withoutNamedEntries(JSON.parse(field)));
  return [...contents, { file, content: withKnipField(manifest, settings) }];
}

function findClearedByNamedEntries({ rootDir, env, snapshot, explain }, own) {
  const roots = listPackageRoots(rootDir, snapshot.repoFiles);
  const contents = [...new Set(roots.flatMap(withEnclosingFolders))].flatMap((folder) =>
    withoutNamedEntriesIn(rootDir, folder),
  );
  if (contents.length === 0) return new Set();
  const remaining = new Set([...own.blockingFindings, ...own.advisoryFindings].map(findingKey));
  return new Set(
    withFilesReplaced(rootDir, contents, () => runKnipInPackages(rootDir, roots, env))
      .map((item) => findingKey(explain(item)))
      .filter((key) => !remaining.has(key)),
  );
}

function describeFiles(files) {
  const more = files.length > 5 ? ` and ${String(files.length - 5)} more` : "";
  return `${files.slice(0, 5).join(", ")}${more}`;
}

function reportUncheckedPlaces(ctx, roots, jsFiles) {
  const homeless = jsFiles.filter((file) => findOwningRoot(roots, file) === undefined);
  if (homeless.length > 0) {
    warn(
      ctx,
      `knip: not checked, because they belong to no package.json: ${describeFiles(homeless)}. ${TO_CHECK_THEM}`,
    );
  }
  for (const root of roots.filter((folder) => folder !== ".")) {
    const [manifest, modules] = ["package.json", "node_modules"].map((name) =>
      path.join(ctx.rootDir, root, name),
    );
    if (mayDeclareDependencies(fs.readFileSync(manifest, "utf8")) && !fs.existsSync(modules)) {
      warn(
        ctx,
        `knip: dependencies of ${root} not installed. Findings about packages and commands may be wrong.`,
      );
    }
  }
}

/**
 * Run Knip dead-code ratchet check against `ctx.rootDir` using the shared repository snapshot.
 * @param {Record<string, any>} ctx
 */
export function checkKnip(ctx) {
  const { rootDir, env, mode, snapshot } = ctx;
  const jsFiles = snapshot.repoFiles.filter((p) => JS_TS_PATTERN.test(p));
  const roots = listPackageRoots(rootDir, snapshot.repoFiles);
  if (roots.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        jsFiles.length === 0
          ? "No JavaScript or TypeScript files found"
          : `No package.json covers the JavaScript or TypeScript files (${describeFiles(jsFiles)}). ${TO_CHECK_THEM}`,
    });
  }
  const { edited, cannotCompare } = compareKnipConfigs(rootDir, snapshot, roots);
  const isConfigEdited = edited.length > 0;
  const explain = createExplainer(rootDir, roots);
  const judge = (judged) => judgeTree({ ...judged, explain }, isConfigEdited);
  if (!isConfigEdited && listActiveRoots(ctx).length === 0) return judge(ctx);
  reportIgnoredSource(ctx);
  reportUncheckedPlaces(ctx, roots, jsFiles);
  const { links } = roots.includes(".")
    ? installRootPackageDependencies(rootDir, trustedInstallBase(snapshot, env), env, {
        log: ctx.log,
      })
    : { links: [] };
  try {
    if (cannotCompare) {
      warn(
        ctx,
        `knip: the configuration on ${snapshot.baseRef} cannot be used, so only the configuration of this change applies until a corrected one merges`,
      );
      return judge(ctx);
    }
    const configuration = {
      tool: "knip",
      changedConfig: edited,
      readChange: (own) => ({
        clearedByNamedEntries: findClearedByNamedEntries({ ...ctx, explain }, own),
      }),
    };
    return judgeWithOwnAndBaseConfig(ctx, configuration, judge);
  } finally {
    removeDependencyLinks(links);
  }
}
