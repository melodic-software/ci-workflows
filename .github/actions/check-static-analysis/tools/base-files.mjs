import { spawnSync } from "node:child_process";

import { LINK_MODE } from "./git-files.mjs";

export const BASE_FILE_UNREADABLE = Symbol("base file unreadable");

const FOLDER_MODE = "040000";
const SUBMODULE_MODE = "160000";
const MAX_ARGUMENTS_LENGTH = 16_000;

function readBlobs(rootDir, ids) {
  const { status, stdout } = spawnSync("git", ["cat-file", "--batch"], {
    cwd: rootDir,
    input: ids.map((id) => `${id}\n`).join(""),
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  let position = 0;
  return ids.map(() => {
    if (status !== 0) return undefined;
    const endOfHeader = stdout.indexOf("\n", position);
    const [, type, size] = stdout.toString("utf8", position, endOfHeader).split(" ");
    const start = endOfHeader + 1;
    position = type === "blob" ? start + Number(size) + 1 : start;
    return type === "blob" ? stdout.subarray(start, position - 1) : undefined;
  });
}

function toEntry(mode, blob) {
  if (blob === undefined) return BASE_FILE_UNREADABLE;
  return mode === LINK_MODE ? { link: blob.toString("utf8") } : { content: blob };
}

const withoutBlob = new Map([
  [FOLDER_MODE, { content: null, isFolder: true }],
  [SUBMODULE_MODE, { content: null, isSubmodule: true }],
]);

function splitByLength(paths) {
  const groups = [];
  let length = MAX_ARGUMENTS_LENGTH;
  for (const file of paths) {
    length += file.length + 1;
    if (length > MAX_ARGUMENTS_LENGTH) {
      groups.push([]);
      length = file.length + 1;
    }
    groups.at(-1).push(file);
  }
  return groups;
}

function listTree(rootDir, baseRef, paths) {
  const options = ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", baseRef, "--"];
  const tree = spawnSync("git", [...options, ...paths], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (tree.error) throw new Error(`git ls-tree could not start: ${tree.error.message}`);
  if (tree.status !== 0) return undefined;
  return tree.stdout
    .split("\0")
    .slice(0, -1)
    .map((line) => {
      const [, mode, id, file] = /^(\d+) \w+ (\w+)\t(.*)$/su.exec(line);
      return { mode, id, file };
    });
}

export function readBaseEntries(rootDir, baseRef, relPaths) {
  const paths = relPaths.map((relPath) => relPath.replace(/\/+$/u, ""));
  const lists = splitByLength(paths).map((group) => listTree(rootDir, baseRef, group));
  if (lists.includes(undefined)) return paths.map(() => BASE_FILE_UNREADABLE);
  const listed = lists.flat();
  const stored = listed.filter(({ mode }) => !withoutBlob.has(mode));
  const blobs =
    stored.length === 0
      ? []
      : readBlobs(
          rootDir,
          stored.map(({ id }) => id),
        );
  const entries = new Map([
    ...listed.map(({ mode, file }) => [file, withoutBlob.get(mode)]),
    ...stored.map(({ mode, file }, index) => [file, toEntry(mode, blobs[index])]),
  ]);
  return paths.map((file) => entries.get(file) ?? { content: null });
}

export const readBaseEntry = (rootDir, baseRef, relPath) =>
  readBaseEntries(rootDir, baseRef, [relPath])[0];

function regularContent(entry) {
  const isRegularOrAbsent =
    entry !== BASE_FILE_UNREADABLE &&
    entry.link === undefined &&
    !entry.isFolder &&
    !entry.isSubmodule;
  return isRegularOrAbsent ? entry.content : BASE_FILE_UNREADABLE;
}

export const readBaseFile = (rootDir, baseRef, relPath) =>
  regularContent(readBaseEntry(rootDir, baseRef, relPath));

export function createBaseFileReader(rootDir, baseRef) {
  const contents = new Map();
  const load = (files) => {
    const missing = [...new Set(files)].filter((file) => !contents.has(file));
    for (const [index, entry] of readBaseEntries(rootDir, baseRef, missing).entries()) {
      contents.set(missing[index], regularContent(entry));
    }
  };
  const read = (file) => {
    load([file]);
    return contents.get(file);
  };
  return { load, read };
}

export function isSameContent(one, other) {
  return one instanceof Buffer && other instanceof Buffer ? one.equals(other) : one === other;
}

export function baseFile(rootDir, baseRef, relPath) {
  const content = readBaseFile(rootDir, baseRef, relPath);
  return content === BASE_FILE_UNREADABLE ? null : content;
}
