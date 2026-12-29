import { spawnSync } from "node:child_process";

import { LINK_MODE } from "./git-files.mjs";

export const BASE_FILE_UNREADABLE = Symbol("base file unreadable");

const FOLDER_MODE = "040000";
const SUBMODULE_MODE = "160000";

export function readBaseEntry(rootDir, baseRef, relPath) {
  const tree = spawnSync(
    "git",
    ["ls-tree", "-z", "--full-tree", baseRef, "--", relPath.replace(/\/+$/u, "")],
    { cwd: rootDir, encoding: "utf8" },
  );
  if (tree.status !== 0) return BASE_FILE_UNREADABLE;
  if (tree.stdout === "") return { content: null };
  const [mode, , id] = tree.stdout.split(/[ \t]/u);
  if (mode === FOLDER_MODE) return { content: null, isFolder: true };
  if (mode === SUBMODULE_MODE) return { content: null, isSubmodule: true };
  const blob = spawnSync("git", ["cat-file", "blob", id], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (blob.status !== 0) return BASE_FILE_UNREADABLE;
  return mode === LINK_MODE ? { link: blob.stdout.toString("utf8") } : { content: blob.stdout };
}

export function readBaseFile(rootDir, baseRef, relPath) {
  const entry = readBaseEntry(rootDir, baseRef, relPath);
  const isRegularOrAbsent =
    entry !== BASE_FILE_UNREADABLE &&
    entry.link === undefined &&
    !entry.isFolder &&
    !entry.isSubmodule;
  return isRegularOrAbsent ? entry.content : BASE_FILE_UNREADABLE;
}

function readBlobs(rootDir, ids) {
  if (ids.length === 0) return [];
  const { status, stdout } = spawnSync("git", ["cat-file", "--batch"], {
    cwd: rootDir,
    input: `${ids.join("\n")}\n`,
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (status !== 0) return ids.map(() => BASE_FILE_UNREADABLE);
  let position = 0;
  return ids.map(() => {
    const endOfHeader = stdout.indexOf("\n", position);
    const [, type, size] = stdout.toString("utf8", position, endOfHeader).split(" ");
    const start = endOfHeader + 1;
    if (type !== "blob") {
      position = start;
      return BASE_FILE_UNREADABLE;
    }
    const end = start + Number(size);
    position = end + 1;
    return stdout.subarray(start, end);
  });
}

function listBaseEntries(rootDir, baseRef) {
  const { status, stdout } = spawnSync("git", ["ls-tree", "-r", "-t", "-z", "--full-tree", baseRef], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
  if (status !== 0) return undefined;
  return new Map(
    stdout
      .split("\0")
      .filter((entry) => entry !== "")
      .map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode, , id] = entry.slice(0, tab).split(" ");
        return [entry.slice(tab + 1), { mode, id }];
      }),
  );
}

const isRegularFile = ({ mode }) => ![LINK_MODE, FOLDER_MODE, SUBMODULE_MODE].includes(mode);

export function createBaseFileReader(rootDir, baseRef) {
  const contents = new Map();
  let entries;
  const load = (files) => {
    entries ??= { byPath: listBaseEntries(rootDir, baseRef) };
    const toRead = [];
    for (const file of files) {
      if (contents.has(file)) continue;
      const entry = entries.byPath?.get(file);
      if (entries.byPath === undefined) contents.set(file, BASE_FILE_UNREADABLE);
      else if (entry === undefined) contents.set(file, null);
      else if (isRegularFile(entry)) toRead.push({ file, id: entry.id });
      else contents.set(file, BASE_FILE_UNREADABLE);
    }
    const blobs = readBlobs(
      rootDir,
      toRead.map(({ id }) => id),
    );
    for (const [index, { file }] of toRead.entries()) contents.set(file, blobs[index]);
  };
  return {
    load,
    read: (file) => {
      load([file]);
      return contents.get(file);
    },
  };
}

export function isSameContent(one, other) {
  return one instanceof Buffer && other instanceof Buffer ? one.equals(other) : one === other;
}

export function baseFile(rootDir, baseRef, relPath) {
  const content = readBaseFile(rootDir, baseRef, relPath);
  return content === BASE_FILE_UNREADABLE ? null : content;
}
