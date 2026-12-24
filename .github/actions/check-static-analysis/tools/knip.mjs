import { spawnSync } from "node:child_process";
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
  SKIP_DIRS_PATTERN,
  withBaseTree,
} from "./git-snapshots.mjs";
import { parseJsonConfig, parseManifest } from "./json-config.mjs";
import { createExplainer, describeFolder, listSome, TO_CHECK_THEM } from "./knip-explanations.mjs";
import { withInheritedConfig } from "./knip-inherited-config.mjs";
import {
  CODE_CONFIG_PATTERN,
  contains,
  findConfigFolder,
  findOwningRoot,
  KNIP_CONFIG_FILES,
  listPackageRoots,
  MANIFEST_PATTERN,
  withEnclosingFolders,
} from "./knip-package-roots.mjs";
import { resolveTrustedNpmBinary, runScanner } from "./npm-provisioner.mjs";
import {
  installPackageRootDependencies,
  isReachedThroughLink,
  isRealFolder,
  linkInstalledPackages,
  linkPackageFolders,
  removeDependencyLinks,
} from "./package-deps.mjs";

const PINNED_KNIP_VERSION = "6.57.0";
export const KNIP = { binary: "knip", npmPackage: "knip", version: PINNED_KNIP_VERSION };

const TYPE_ONLY_PATTERN = /\b(?:import|export)\s+type\s+[^;"'`]*?\bfrom\s*(["'`])[^"'`\n]*\1/gu;
const BUILTIN_IMPORT_PATTERN = /\bimport\s+(?:[\w$*{},\s]+?\s+from\s*)?(["'])node:[\w/]+\1/gu;
const MODULE_LOAD_PATTERN = /\b(?:import|require)\b|\bfrom\s*["'`]/u;

function packageField(content, name) {
  if (content === null) return undefined;
  try {
    const pkg = parseManifest(content);
    return JSON.stringify(pkg && typeof pkg === "object" ? pkg[name] : undefined);
  } catch {
    return null;
  }
}

const NOT_A_REGULAR_FILE = Symbol("not a regular file");
const DIRECTORY = Symbol("directory");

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

function isAnyPartLinked(rootDir, prefix, folder) {
  const depth = prefix.split("/").length - 1;
  const top = path.resolve(rootDir, "../".repeat(depth));
  return (
    path.resolve(top, prefix) !== path.resolve(rootDir) ||
    fs.lstatSync(top).isSymbolicLink() ||
    isReachedThroughLink(rootDir, folder)
  );
}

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

function withoutCodeOfRemovedPackage(configs, pkg) {
  const isRemoved = pkg.head === null && pkg.base !== null;
  return isRemoved ? configs.filter(({ name }) => !CODE_CONFIG_PATTERN.test(name)) : configs;
}

function createBaseReader(rootDir, baseRef, files) {
  const { status, stdout } = spawnSync(
    "git",
    ["ls-tree", "-z", "--name-only", "--full-tree", baseRef, "--", ...files],
    { cwd: rootDir, encoding: "utf8" },
  );
  const present = status === 0 ? new Set(stdout.split("\0")) : undefined;
  return (file) =>
    present === undefined || present.has(file) ? readBaseFile(rootDir, baseRef, file) : null;
}

export function compareKnipConfig(rootDir, snapshot, folder = ".", folderOnBase = folder) {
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
  if (isAnyPartLinked(rootDir, prefix, folder))
    return refuse("the checked folder is reached through a symbolic link. Fix: pass its real path");
  const pathOnBase = (name) => `${prefix}${path.posix.join(folderOnBase, name)}`;
  const readOnBase = createBaseReader(
    rootDir,
    baseRef,
    [...KNIP_CONFIG_FILES, "package.json"].map(pathOnBase),
  );
  const read = (name) => ({
    name,
    head: workingFile(rootDir, path.posix.join(folder, name)),
    base: readOnBase(pathOnBase(name)),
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
  const comparable = withoutCodeOfRemovedPackage(differing, pkg);
  const edited = comparable.map(({ name, base }) => ({
    file: name,
    name,
    content: base,
  }));
  if (headField !== baseField) edited.push(...restoreKnipField(pkg, baseField, configs));
  const cannotCompare =
    baseField === null ||
    [...configs, pkg].some(({ base }) => base === BASE_FILE_UNREADABLE) ||
    loadsModules(comparable.map(({ name, base }) => ({ name, content: base })));
  return { edited, cannotCompare };
}

function createBaseConfigLookup(rootDir, snapshot) {
  const prefix = repoPrefix(rootDir) ?? "";
  const baseConfigs = new Set(
    snapshot.listBaseTreeFiles((file) => KNIP_CONFIG_FILES.includes(path.posix.basename(file))),
  );
  const readManifest = (folder) =>
    readBaseFile(
      rootDir,
      snapshot.resolvedBaseRef,
      `${prefix}${path.posix.join(folder, "package.json")}`,
    );
  return (folder) =>
    KNIP_CONFIG_FILES.some((name) => baseConfigs.has(path.posix.join(folder, name))) ||
    Boolean(packageField(readManifest(folder), "knip"));
}

const hasConfigFile = (rootDir, folder) =>
  KNIP_CONFIG_FILES.some((name) => fs.existsSync(path.join(rootDir, folder, name)));

function listConfiguredMembers(rootDir, snapshot, roots) {
  if (!snapshot.resolvedBaseRef) return [];
  const hasConfigOnBase = createBaseConfigLookup(rootDir, snapshot);
  const hasConfig = (folder) =>
    hasConfigFile(rootDir, folder) ||
    packageField(workingFile(rootDir, path.posix.join(folder, "package.json")), "knip");
  return snapshot.repoFiles
    .filter((file) => path.posix.basename(file) === "package.json")
    .map((file) => path.posix.dirname(file))
    .filter((folder) => !roots.includes(folder))
    .filter((folder) => hasConfig(folder) || hasConfigOnBase(folder));
}

const isLinkedFolder = (rootDir, folder) =>
  fs.existsSync(path.join(rootDir, folder)) && isReachedThroughLink(rootDir, folder);

function listFoldersWithoutTheirPackage(rootDir, snapshot) {
  const manifests = new Set(snapshot.repoFiles.filter((file) => MANIFEST_PATTERN.test(file)));
  return snapshot
    .listBaseTreeFiles((file) => MANIFEST_PATTERN.test(file) && !manifests.has(file))
    .map((file) => path.posix.dirname(file))
    .filter((folder) => isRealFolder(rootDir, folder));
}

const movedManifests = ({ renames }) =>
  [...renames].filter(
    ([former, current]) =>
      [former, current].every((file) => MANIFEST_PATTERN.test(file)) &&
      !SKIP_DIRS_PATTERN.test(current),
  );

function listFormerFolders({ rootDir, snapshot }) {
  const hasConfigOnBase = createBaseConfigLookup(rootDir, snapshot);
  return new Map(
    movedManifests(snapshot)
      .map(([former, current]) => [path.posix.dirname(current), path.posix.dirname(former)])
      .filter(([current, former]) => !hasConfigOnBase(current) && !hasConfigFile(rootDir, former)),
  );
}

function compareKnipConfigs(rootDir, snapshot, roots) {
  const configuredMembers = listConfiguredMembers(rootDir, snapshot, roots);
  const packages = [...roots, ...listFoldersWithoutTheirPackage(rootDir, snapshot)];
  const folders = [...new Set([...packages.flatMap(withEnclosingFolders), ...configuredMembers])];
  const formerFolders = listFormerFolders({ rootDir, snapshot });
  return folders.map((folder) => {
    const { edited, cannotCompare, refusal } = compareKnipConfig(
      rootDir,
      snapshot,
      folder,
      formerFolders.get(folder),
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
    return { folder, edited: atRoot, cannotCompare };
  });
}

function assertNothingSkipped(stderr) {
  const skipped = /Skipping workspace .*/u.exec(stderr)?.[0];
  if (skipped === undefined) return;
  throw new Error(
    `knip left a package out: ${skipped}. Fix: correct that package.json. Not a fix: turning knip off`,
  );
}

function parseReport(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readReport({ stdout, stderr }, root) {
  const report = /\{"issues":.*$/u.exec(stdout.trimEnd())?.[0] ?? "";
  if (Array.isArray(parseReport(report)?.issues)) return report;
  const detail = stderr.trim().slice(0, 300);
  throw new Error(
    `knip did not finish its report for ${describeFolder(root)}${detail ? ` (${detail})` : ""}, so its findings there are unknown. knip runs the code of tool configurations, such as vite.config.ts. Fix: if one of them calls process.exit() or writes to stdout when the process ends, remove that. Not a fix: turning off knip, or its plugin for that tool`,
  );
}

function runKnip(cwd, env, { root, configArgs }) {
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
    parse: (output) => {
      assertNothingSkipped(output.stderr);
      return parseKnipJsonFindings(readReport(output, root), cwd);
    },
  });
}

function runKnipInPackages(rootDir, roots, env) {
  return roots.flatMap((root) =>
    withInheritedConfig(rootDir, root, (configArgs) =>
      runKnip(path.join(rootDir, root), env, { root, configArgs }),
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

function copyKnipConfig(rootDir, baseDir, folder, folderOnBase = folder) {
  if (!fs.existsSync(path.join(baseDir, folderOnBase))) return;
  for (const name of KNIP_CONFIG_FILES) {
    const head = path.join(rootDir, folder, name);
    const base = path.join(baseDir, folderOnBase, name);
    fs.rmSync(base, { force: true });
    if (fs.existsSync(head)) fs.copyFileSync(head, base);
  }
  const manifests = [path.join(rootDir, folder), path.join(baseDir, folderOnBase)].map((dir) =>
    path.join(dir, "package.json"),
  );
  if (!manifests.every((manifest) => fs.existsSync(manifest))) return;
  const [head, base] = manifests.map((manifest) => parseManifest(fs.readFileSync(manifest)));
  fs.writeFileSync(manifests[1], JSON.stringify({ ...base, knip: head.knip }));
}

function copyKnipConfigs({ rootDir, snapshot }, baseDir, manifests) {
  const folders = [
    ...listPackageRoots(rootDir, snapshot.repoFiles),
    ...manifests.map((manifest) => path.posix.dirname(manifest)),
  ].flatMap(withEnclosingFolders);
  const formerFolders = listFormerFolders({ rootDir, snapshot });
  const movedAway = new Set(formerFolders.values());
  for (const folder of new Set([...folders, ...formerFolders.keys()])) {
    if (movedAway.has(folder) || isLinkedFolder(rootDir, folder)) continue;
    copyKnipConfig(rootDir, baseDir, folder, formerFolders.get(folder));
  }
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
  const { rootDir, env, snapshot, packages } = judged;
  const files = snapshot.listBaseTreeFiles(() => true);
  const manifests = files.filter((p) => MANIFEST_PATTERN.test(p));
  if (manifests.length === 0) return [];
  return withBaseTree(rootDir, snapshot.diffBaseRef, (baseDir) => {
    linkPackageFolders(baseDir, packages.onBase);
    const foldersInstalledFromBase = new Set(packages.onBase.map(({ folder }) => folder));
    for (const manifest of manifests) {
      if (foldersInstalledFromBase.has(path.posix.dirname(manifest))) continue;
      const current = snapshot.renames.get(manifest) ?? manifest;
      const installedDir = path.join(rootDir, path.dirname(current), "node_modules");
      const baseModules = path.join(baseDir, path.dirname(manifest), "node_modules");
      if (fs.existsSync(installedDir) && !fs.existsSync(baseModules)) {
        linkInstalledPackages(installedDir, baseModules);
      }
    }
    replaceInvalidManifests(rootDir, baseDir, manifests);
    if (isConfigEdited) copyKnipConfigs(judged, baseDir, manifests);
    return runKnipInPackages(baseDir, listActiveRoots({ ...judged, rootDir: baseDir }, files), env);
  });
}

function withLinkedPackages(rootDir, folders, run) {
  const links = linkPackageFolders(rootDir, folders);
  try {
    return run();
  } finally {
    removeDependencyLinks(links);
  }
}

function listPackagesForBase({ onBase, onHead }) {
  const foldersInstalledFromBase = new Set(onBase.map(({ folder }) => folder));
  return [...onBase, ...onHead.filter(({ folder }) => !foldersInstalledFromBase.has(folder))];
}

function withPackages({ rootDir, snapshot, isUnchangedBase, packages }, run) {
  const installed = isUnchangedBase ? listPackagesForBase(packages) : packages.onHead;
  return withLinkedPackages(rootDir, installed, () => {
    const inFormerFolders = movedManifests(snapshot)
      .filter(([former]) => fs.existsSync(path.join(rootDir, former)))
      .map(([former, current]) => ({
        installedDir: path.join(rootDir, path.dirname(current), "node_modules"),
        folder: path.posix.dirname(former),
      }));
    return withLinkedPackages(rootDir, inFormerFolders, run);
  });
}

const checksEveryPackage = ({ mode, maxFindings }) => mode !== "auto" || maxFindings !== undefined;

function listActiveRoots(judged, files = judged.snapshot.repoFiles) {
  const { rootDir } = judged;
  const roots = listPackageRoots(rootDir, files);
  return checksEveryPackage(judged)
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
    baseFindings,
    maxFindings,
    mode,
  });
}

const isWildcardEntry = (entry) => /[*?[(!]|\{[^}]*\.\.[^}]*\}/u.test(entry.replace(/!$/u, ""));

const hasNamedEntry = ({ entry = [], workspaces = {} }) =>
  [entry].flat().some((item) => !isWildcardEntry(item)) ||
  Object.values(workspaces).some(hasNamedEntry);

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
    if (!(content instanceof Buffer) || CODE_CONFIG_PATTERN.test(file)) return [];
    const config = parseJsonConfig(content);
    return hasNamedEntry(config)
      ? [{ file, content: JSON.stringify(withoutNamedEntries(config)) }]
      : [];
  });
  const file = path.posix.join(folder, "package.json");
  const manifest = workingFile(rootDir, file);
  const field = packageField(manifest, "knip");
  const config = field ? JSON.parse(field) : {};
  if (!hasNamedEntry(config)) return contents;
  const settings = JSON.stringify(withoutNamedEntries(config));
  return [...contents, { file, content: withKnipField(manifest, settings) }];
}

function findClearedByNamedEntries(judged, own) {
  const { rootDir, env, explain } = judged;
  const roots = listActiveRoots(judged);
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

function assertStillChecked(ctx, homeless) {
  const { rootDir, isOffOnBase, snapshot } = ctx;
  if (isOffOnBase || !snapshot.resolvedBaseRef || homeless.length === 0) return;
  const hasConfigOnBase = createBaseConfigLookup(rootDir, snapshot);
  const wasChecked = (folder) =>
    checksEveryPackage(ctx) || withEnclosingFolders(folder).some(hasConfigOnBase);
  const removed = snapshot
    .listBaseTreeFiles((file) => MANIFEST_PATTERN.test(file))
    .map((file) => path.posix.dirname(file))
    .filter((folder) => homeless.some((file) => contains(folder, file)) && wasChecked(folder));
  if (removed.length === 0) return;
  const files = homeless.filter((file) => removed.some((folder) => contains(folder, file)));
  throw new Error(
    `this change removes the package.json from ${listSome(removed)}, so knip would no longer check ${listSome(files)}. Fix: keep a package.json in that folder or in one above it, or delete the files. Not a fix: turning knip off`,
  );
}

function reportUncheckedFiles(ctx, homeless) {
  if (homeless.length === 0) return;
  warn(
    ctx,
    `knip: not checked, because they belong to no package.json: ${listSome(homeless)}. ${TO_CHECK_THEM}`,
  );
}

export function checkKnip(ctx) {
  const { rootDir, env, mode, snapshot } = ctx;
  const jsFiles = snapshot.repoFiles.filter((p) => JS_TS_PATTERN.test(p));
  const roots = listPackageRoots(rootDir, snapshot.repoFiles);
  const homeless = jsFiles.filter((file) => findOwningRoot(roots, file) === undefined);
  assertStillChecked(ctx, homeless);
  if (roots.length === 0) {
    return evaluateStaticAnalysisRatchet({
      tool: "knip",
      findings: [],
      mode,
      skippedReason:
        jsFiles.length === 0
          ? "No JavaScript or TypeScript files found"
          : `No package.json covers the JavaScript or TypeScript files (${listSome(jsFiles)}). ${TO_CHECK_THEM}`,
    });
  }
  const comparisons = compareKnipConfigs(rootDir, snapshot, roots);
  const isConfigEdited = comparisons.some(({ edited }) => edited.length > 0);
  const incomparable = comparisons.filter(({ cannotCompare }) => cannotCompare);
  const explain = createExplainer(rootDir, roots);
  if (!isConfigEdited && listActiveRoots(ctx).length === 0) return judgeTree(ctx, isConfigEdited);
  reportIgnoredSource(ctx);
  reportUncheckedFiles(ctx, homeless);
  const packages = installPackageRootDependencies(
    rootDir,
    roots,
    snapshot.resolvedBaseRef || "HEAD",
    env,
    { log: ctx.log, renames: snapshot.renames },
  );
  const checked = { ...ctx, explain, packages };
  const judge = (judged) => withPackages(judged, () => judgeTree(judged, isConfigEdited));
  if (incomparable.length > 0) {
    warn(
      ctx,
      `knip: the configuration on ${snapshot.baseRef} cannot be used in ${listSome(incomparable.map(({ folder }) => describeFolder(folder)))}, so only the configuration of this change applies there until a corrected one merges`,
    );
  }
  const configuration = {
    tool: "knip",
    changedConfig: comparisons
      .filter((comparison) => !incomparable.includes(comparison))
      .flatMap(({ edited }) => edited),
    readChange: (own) => ({
      clearedByNamedEntries: withPackages(checked, () => findClearedByNamedEntries(checked, own)),
    }),
  };
  return judgeWithOwnAndBaseConfig(checked, configuration, judge);
}
