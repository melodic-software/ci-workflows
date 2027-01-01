import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { readBaseEntries } from "./base-files.mjs";
import { repoPrefix } from "./git-files.mjs";
import { makeTemporaryFolder, withTemporaryFolder } from "./temporary-folders.mjs";
import { withWorkCopy } from "./work-copy.mjs";

const MAX_BASE_FILE_BYTES = 8 * 1024 * 1024;

export function stageBaseSnapshots(rootDir, resolvedBaseRef, files) {
  const tmpDir = makeTemporaryFolder("base");
  const staged = [];
  for (const rel of files) {
    const res = spawnSync("git", ["show", `${resolvedBaseRef}:${rel}`], {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: MAX_BASE_FILE_BYTES,
    });
    if (res.status !== 0 || !res.stdout) continue;
    const dest = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, res.stdout);
    staged.push(rel);
  }
  return { tmpDir, staged };
}

function checkOutTree(rootDir, baseRef, tmpDir) {
  const treeDir = path.join(tmpDir, "tree");
  const env = {
    ...process.env,
    GIT_INDEX_FILE: path.join(tmpDir, "index"),
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  const git = (...args) => {
    const res = spawnSync("git", args, { cwd: rootDir, env, encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(
        `git ${args.join(" ")} could not copy the base revision ${baseRef}: ${res.error?.message ?? res.stderr.trim()}`,
      );
    }
    return res.stdout;
  };
  const rootPrefix = git("rev-parse", "--show-prefix").replace(/\n$/u, "");
  git("read-tree", baseRef);
  const topFolder = git("rev-parse", "--show-toplevel").replace(/\n$/u, "");
  git("-C", topFolder, "checkout-index", "--all", `--prefix=${treeDir}/`);
  const baseDir = path.join(treeDir, rootPrefix);
  fs.mkdirSync(baseDir, { recursive: true });
  return { baseDir, treeDir };
}

export function withBaseTree(rootDir, baseRef, scan) {
  return withTemporaryFolder("base", (tmpDir) => {
    const { baseDir, treeDir } = checkOutTree(rootDir, baseRef, tmpDir);
    return scan(baseDir, treeDir);
  });
}

function isRegularFileInside(realRoot, abs) {
  if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) return false;
  const realParent = fs.realpathSync(path.dirname(abs));
  return realParent === realRoot || realParent.startsWith(`${realRoot}${path.sep}`);
}

export function withBaseContent(rootDir, baseRef, { files, renames }, scan) {
  const basePaths = new Map([...renames].map(([basePath, currentPath]) => [currentPath, basePath]));
  const prefix = repoPrefix(rootDir) ?? "";
  const pathOnBase = (file) => basePaths.get(`${prefix}${file}`) ?? `${prefix}${file}`;
  const realRoot = fs.realpathSync(rootDir);
  const present = files.filter((file) => isRegularFileInside(realRoot, path.join(rootDir, file)));
  const entries = readBaseEntries(rootDir, baseRef, present.map(pathOnBase))
    .map((entry, index) => ({ file: present[index], content: entry.content }))
    .filter(({ content }) => content instanceof Buffer);
  if (entries.length === 0) return [];
  const staged = entries.map(({ file }) => file);
  return withWorkCopy(rootDir, entries, (copyDir) => scan(copyDir, staged, pathOnBase));
}
