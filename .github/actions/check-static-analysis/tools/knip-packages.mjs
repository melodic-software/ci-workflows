import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { JS_TS_PATTERN } from "./git-snapshots.mjs";
import { parseJsonConfig, parseManifest } from "./json-config.mjs";

export const KNIP_CONFIG_FILES = [
  "knip.json",
  "knip.jsonc",
  ".knip.json",
  ".knip.jsonc",
  "knip.ts",
  "knip.js",
  "knip.config.ts",
  "knip.config.js",
];
export const CODE_CONFIG_PATTERN = /\.[jt]s$/u;
const MANIFEST_PATTERN = /(?:^|\/)package\.json$/u;
const FIELDS_KNIP_CANNOT_JUDGE = new Set([
  "$schema",
  "description",
  "engines",
  "license",
  "name",
  "private",
  "type",
  "version",
]);

const contains = (folder, file) => folder === "." || file.startsWith(`${folder}/`);
const folderDepth = (folder) => (folder === "." ? 0 : folder.split("/").length);
const outermostFirst = (one, other) => folderDepth(one) - folderDepth(other);

export function withEnclosingFolders(folder) {
  const folders = [folder];
  while (folders.at(-1) !== ".") folders.push(path.posix.dirname(folders.at(-1)));
  return folders;
}

function parseFile(rootDir, file, parse) {
  try {
    return parse(fs.readFileSync(path.join(rootDir, file)));
  } catch (error) {
    throw new Error(
      `${file} is not valid JSON (${error.message}). Fix: correct it. Not a fix: leaving the file out, or turning knip off`,
      { cause: error },
    );
  }
}

const readManifest = (rootDir, folder) =>
  parseFile(rootDir, path.posix.join(folder, "package.json"), parseManifest) ?? {};

function readOwnConfig(rootDir, folder) {
  const exists = (name) => fs.existsSync(path.join(rootDir, folder, name));
  const field = exists("package.json") ? readManifest(rootDir, folder).knip : undefined;
  const name = KNIP_CONFIG_FILES.find(exists);
  if (name === undefined) return field === undefined ? undefined : { settings: field };
  const file = path.posix.join(folder, name);
  return CODE_CONFIG_PATTERN.test(name)
    ? { codeFile: path.join(rootDir, file), settings: field }
    : { settings: { ...field, ...parseFile(rootDir, file, parseJsonConfig) } };
}

function listWorkspacePatterns(rootDir, folder) {
  const { workspaces = [] } = readManifest(rootDir, folder);
  const listed = Array.isArray(workspaces) ? workspaces : (workspaces.packages ?? []);
  const configured = Object.keys(readOwnConfig(rootDir, folder)?.settings?.workspaces ?? {});
  return [...listed, ...configured].map((pattern) => pattern.replace(/^(!?)\.\//u, "$1"));
}

function hasWorkspace(rootDir, folder, member) {
  const patterns = listWorkspacePatterns(rootDir, folder);
  const relative = path.posix.relative(folder, member);
  const matches = (pattern) => path.posix.matchesGlob(relative, pattern.replace(/\/$/u, ""));
  return (
    patterns.some((pattern) => !pattern.startsWith("!") && matches(pattern)) &&
    !patterns.some((pattern) => pattern.startsWith("!") && matches(pattern.slice(1)))
  );
}

const onlySetsModuleType = (rootDir, folder) =>
  readOwnConfig(rootDir, folder) === undefined &&
  Object.keys(readManifest(rootDir, folder)).every((field) => FIELDS_KNIP_CANNOT_JUDGE.has(field));

export function listPackageRoots(rootDir, files) {
  const sources = files.filter((file) => JS_TS_PATTERN.test(file));
  const folders = files
    .filter((file) => MANIFEST_PATTERN.test(file) && fs.existsSync(path.join(rootDir, file)))
    .map((file) => path.posix.dirname(file))
    .toSorted(outermostFirst);
  const roots = [];
  for (const folder of folders) {
    const enclosing = roots.filter((root) => contains(root, folder));
    const isPartOfAnother =
      enclosing.some((root) => hasWorkspace(rootDir, root, folder)) ||
      (enclosing.length > 0 && onlySetsModuleType(rootDir, folder));
    if (!isPartOfAnother) roots.push(folder);
  }
  return roots.filter((root) => sources.some((file) => contains(root, file)));
}

export const findOwningRoot = (roots, file) =>
  roots
    .filter((root) => contains(root, file))
    .toSorted(outermostFirst)
    .at(-1);

export const findConfigFolder = (rootDir, folder) =>
  withEnclosingFolders(folder).find((candidate) => readOwnConfig(rootDir, candidate));

export function withInheritedConfig(rootDir, folder, run) {
  const configFolder = findConfigFolder(rootDir, folder);
  if (configFolder === undefined || configFolder === folder) return run([]);
  const { codeFile, settings } = readOwnConfig(rootDir, configFolder);
  if (codeFile) return run(["--config", codeFile]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-knip-"));
  try {
    const file = path.join(tmpDir, "knip.json");
    fs.writeFileSync(file, JSON.stringify(settings));
    return run(["--config", file]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
