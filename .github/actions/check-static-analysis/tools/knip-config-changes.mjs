import fs from "node:fs";
import path from "node:path";

import {
  BASE_FILE_UNREADABLE,
  createBaseFileReader,
  isSameContent,
  repoPrefix,
} from "./git-snapshots.mjs";
import { parseManifest } from "./json-config.mjs";
import {
  CODE_CONFIG_PATTERN,
  KNIP_CONFIG_FILES,
  MANIFEST_PATTERN,
  withEnclosingFolders,
} from "./knip-package-roots.mjs";
import { isReachedThroughLink, isRealFolder } from "./package-deps.mjs";

const TYPE_ONLY_PATTERN = /\b(?:import|export)\s+type\s+[^;"'`]*?\bfrom\s*(["'`])[^"'`\n]*\1/gu;
const BUILTIN_IMPORT_PATTERN = /\bimport\s+(?:[\w$*{},\s]+?\s+from\s*)?(["'])node:[\w/]+\1/gu;
const MODULE_LOAD_PATTERN = /\b(?:import|require)\b|\bfrom\s*["'`]/u;

export function packageField(content, name) {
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

export function workingFile(rootDir, relPath) {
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

export function withKnipField(manifest, field) {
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

function openKnipBase(rootDir, { resolvedBaseRef, diffBaseRef }) {
  const prefix = repoPrefix(rootDir);
  const reader = createBaseFileReader(rootDir, resolvedBaseRef);
  const mergeBaseReader = createBaseFileReader(rootDir, diffBaseRef);
  const pathOnBase = (folder, name) => `${prefix ?? ""}${path.posix.join(folder, name)}`;
  return {
    prefix,
    read: (folder, name) => reader.read(pathOnBase(folder, name)),
    readAtMergeBase: (folder, name) => mergeBaseReader.read(pathOnBase(folder, name)),
    load: (folders) =>
      reader.load(
        folders.flatMap((folder) =>
          [...KNIP_CONFIG_FILES, "package.json"].map((name) => pathOnBase(folder, name)),
        ),
      ),
  };
}

const unlessOnlyBaseChanged = (head, onBase, readAtMergeBase) =>
  isSameContent(head, onBase) || !isSameContent(head, readAtMergeBase()) ? onBase : head;

export function compareKnipConfig(
  rootDir,
  snapshot,
  folder = ".",
  folderOnBase = folder,
  base = openKnipBase(rootDir, snapshot),
) {
  const refuse = (refusal) => ({ edited: [], refusal });
  const baseRef = snapshot.resolvedBaseRef;
  if (!baseRef) {
    return snapshot.baseRef
      ? refuse(
          `the base branch ${snapshot.baseRef} is not in this clone. Fix: fetch it, then run again`,
        )
      : { edited: [] };
  }
  if (base.prefix === null)
    return refuse(
      "git cannot tell where the checked folder is in the repository. Fix: run the check in a git checkout",
    );
  if (isAnyPartLinked(rootDir, base.prefix, folder))
    return refuse("the checked folder is reached through a symbolic link. Fix: pass its real path");
  base.load([folderOnBase]);
  const readAtMergeBase = (name) => base.readAtMergeBase(folderOnBase, name);
  const read = (name) => ({
    name,
    head: workingFile(rootDir, path.posix.join(folder, name)),
    base: base.read(folderOnBase, name),
  });
  const configs = KNIP_CONFIG_FILES.map(read).map(({ name, head, base: onBase }) => ({
    name,
    head,
    base: unlessOnlyBaseChanged(head, onBase, () => readAtMergeBase(name)),
  }));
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
  const fieldOnBase = (field) =>
    unlessOnlyBaseChanged(packageField(pkg.head, field), packageField(pkg.base, field), () =>
      packageField(readAtMergeBase("package.json"), field),
    );
  const headField = packageField(pkg.head, "knip");
  if (headField === null) return refuse("package.json is not valid JSON. Fix: correct it");
  const usesCode = configs.some(
    ({ name, head }) => head !== null && CODE_CONFIG_PATTERN.test(name),
  );
  if (usesCode && packageField(pkg.head, "type") !== fieldOnBase("type")) {
    return refuse(
      `this change edits the type field of package.json, which decides how the code of the knip configuration loads. ${USE_JSON_CONFIG}`,
    );
  }
  if (loadsModules(configs.map(({ name, head }) => ({ name, content: head })))) {
    return refuse(
      `the knip configuration imports modules, and an edit of those would go unseen. ${USE_JSON_CONFIG}`,
    );
  }
  const baseField = fieldOnBase("knip");
  const comparable = withoutCodeOfRemovedPackage(differing, pkg);
  const edited = comparable.map(({ name, base }) => ({ file: name, name, content: base }));
  if (headField !== baseField) edited.push(...restoreKnipField(pkg, baseField, configs));
  const cannotCompare =
    baseField === null ||
    [...configs, pkg].some(({ base }) => base === BASE_FILE_UNREADABLE) ||
    loadsModules(comparable.map(({ name, base }) => ({ name, content: base })));
  return { edited, cannotCompare };
}

export function createBaseConfigLookup(rootDir, snapshot, base = openKnipBase(rootDir, snapshot)) {
  return (folder) => {
    base.load([folder]);
    return (
      KNIP_CONFIG_FILES.some((name) => base.read(folder, name) !== null) ||
      Boolean(packageField(base.read(folder, "package.json"), "knip"))
    );
  };
}

const hasConfigFile = (rootDir, folder) =>
  KNIP_CONFIG_FILES.some((name) => fs.existsSync(path.join(rootDir, folder, name)));

function listConfiguredMembers(rootDir, snapshot, roots, base) {
  if (!snapshot.resolvedBaseRef) return [];
  const hasConfigOnBase = createBaseConfigLookup(rootDir, snapshot, base);
  const hasConfig = (folder) =>
    hasConfigFile(rootDir, folder) ||
    packageField(workingFile(rootDir, path.posix.join(folder, "package.json")), "knip");
  return snapshot.repoFiles
    .filter((file) => path.posix.basename(file) === "package.json")
    .map((file) => path.posix.dirname(file))
    .filter((folder) => !roots.includes(folder))
    .filter((folder) => hasConfig(folder) || hasConfigOnBase(folder));
}

function listFoldersWithoutTheirPackage(rootDir, snapshot) {
  const manifests = new Set(snapshot.repoFiles.filter((file) => MANIFEST_PATTERN.test(file)));
  return snapshot
    .listBaseTreeFiles((file) => MANIFEST_PATTERN.test(file) && !manifests.has(file))
    .map((file) => path.posix.dirname(file))
    .filter((folder) => isRealFolder(rootDir, folder));
}

export const movedManifests = ({ renames, isSkipped }) =>
  [...renames].filter(
    ([former, current]) =>
      [former, current].every((file) => MANIFEST_PATTERN.test(file)) && !isSkipped(current),
  );

export function listFormerFolders({ rootDir, snapshot }, base = undefined) {
  const hasConfigOnBase = createBaseConfigLookup(rootDir, snapshot, base);
  return new Map(
    movedManifests(snapshot)
      .map(([former, current]) => [path.posix.dirname(current), path.posix.dirname(former)])
      .filter(([current, former]) => !hasConfigOnBase(current) && !hasConfigFile(rootDir, former)),
  );
}

export function compareKnipConfigs(rootDir, snapshot, roots) {
  const base = openKnipBase(rootDir, snapshot);
  if (snapshot.resolvedBaseRef) {
    base.load(
      snapshot.repoFiles
        .filter((file) => path.posix.basename(file) === "package.json")
        .flatMap((file) => withEnclosingFolders(path.posix.dirname(file))),
    );
  }
  const configuredMembers = listConfiguredMembers(rootDir, snapshot, roots, base);
  const packages = [...roots, ...listFoldersWithoutTheirPackage(rootDir, snapshot)];
  const folders = [...new Set([...packages.flatMap(withEnclosingFolders), ...configuredMembers])];
  const formerFolders = listFormerFolders({ rootDir, snapshot }, base);
  return folders.map((folder) => {
    const { edited, cannotCompare, refusal } = compareKnipConfig(
      rootDir,
      snapshot,
      folder,
      formerFolders.get(folder),
      base,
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
