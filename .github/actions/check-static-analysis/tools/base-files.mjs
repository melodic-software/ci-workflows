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

export function isSameContent(one, other) {
  return one instanceof Buffer && other instanceof Buffer ? one.equals(other) : one === other;
}

export function baseFile(rootDir, baseRef, relPath) {
  const content = readBaseFile(rootDir, baseRef, relPath);
  return content === BASE_FILE_UNREADABLE ? null : content;
}
