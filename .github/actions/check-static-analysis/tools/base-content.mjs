import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { repoPrefix } from "./git-files.mjs";
import { makeTemporaryFolder, withTemporaryFolder } from "./temporary-folders.mjs";
import { withWorkingCopy } from "./working-copy.mjs";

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
  return baseDir;
}

export function withBaseTree(rootDir, baseRef, scan) {
  return withTemporaryFolder("base", (tmpDir) => scan(checkOutTree(rootDir, baseRef, tmpDir)));
}

function isInside(realRoot, folder) {
  const real = fs.realpathSync(folder);
  return real === realRoot || real.startsWith(`${realRoot}${path.sep}`);
}

function replaceContent(copyDir, { file, content }) {
  const abs = path.join(copyDir, file);
  const folder = path.dirname(abs);
  fs.mkdirSync(folder, { recursive: true });
  if (!isInside(fs.realpathSync(copyDir), folder)) return [];
  fs.rmSync(abs, { force: true });
  fs.writeFileSync(abs, content);
  return [file];
}

export function withBaseContent(
  { rootDir, diffBaseRef, files, renames, readsWholeFolder = false },
  scan,
) {
  const basePaths = new Map([...renames].map(([basePath, currentPath]) => [currentPath, basePath]));
  const prefix = repoPrefix(rootDir) ?? "";
  const pathOnBase = (file) => basePaths.get(`${prefix}${file}`) ?? `${prefix}${file}`;
  const realRoot = fs.realpathSync(rootDir);
  const contents = files.flatMap((file) => {
    const abs = path.join(rootDir, file);
    const isRegularFile = fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile();
    if (!isRegularFile || !isInside(realRoot, path.dirname(abs))) return [];
    const { status, stdout } = spawnSync(
      "git",
      ["cat-file", "--filters", `--path=${prefix}${file}`, `${diffBaseRef}:${pathOnBase(file)}`],
      {
        cwd: rootDir,
        env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
        encoding: "buffer",
        maxBuffer: MAX_BASE_FILE_BYTES,
      },
    );
    return status === 0 && stdout ? [{ file, content: stdout }] : [];
  });
  if (contents.length === 0) return [];
  return withWorkingCopy(
    rootDir,
    contents.map(({ file }) => file),
    (copyDir) => {
      const staged = contents.flatMap((entry) => replaceContent(copyDir, entry));
      return staged.length === 0
        ? []
        : scan(copyDir, staged, { ref: diffBaseRef, pathOf: pathOnBase });
    },
    { isWhole: readsWholeFolder },
  );
}
