import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { repoPrefix } from "./git-files.mjs";
import { deferTerminationSignals } from "./termination-signals.mjs";

const MAX_BASE_FILE_BYTES = 8 * 1024 * 1024;
const BASE_COPY_PREFIX = "sa-base-";

export function stageBaseSnapshots(rootDir, resolvedBaseRef, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), BASE_COPY_PREFIX));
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

export function withBaseTree(rootDir, baseRef, scan) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), BASE_COPY_PREFIX));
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
  try {
    const rootPrefix = git("rev-parse", "--show-prefix").replace(/\n$/u, "");
    git("read-tree", baseRef);
    const topFolder = git("rev-parse", "--show-toplevel").replace(/\n$/u, "");
    git("-C", topFolder, "checkout-index", "--all", `--prefix=${treeDir}/`);
    const baseDir = path.join(treeDir, rootPrefix);
    fs.mkdirSync(baseDir, { recursive: true });
    return scan(baseDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isRegularFileInside(realRoot, abs) {
  if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) return false;
  const realParent = fs.realpathSync(path.dirname(abs));
  return realParent === realRoot || realParent.startsWith(`${realRoot}${path.sep}`);
}

function restoreContent({ abs, head }) {
  try {
    fs.writeFileSync(abs, head);
    return fs.readFileSync(abs).equals(head);
  } catch {
    return false;
  }
}

export function withBaseContentInPlace(rootDir, resolvedBaseRef, files, renames, scan) {
  const basePaths = new Map([...renames].map(([basePath, currentPath]) => [currentPath, basePath]));
  const prefix = repoPrefix(rootDir) ?? "";
  const pathOnBase = (file) => basePaths.get(`${prefix}${file}`) ?? `${prefix}${file}`;
  const realRoot = fs.realpathSync(rootDir);
  const swapped = [];
  const staged = [];
  deferTerminationSignals();
  let outcome;
  try {
    for (const rel of files) {
      const abs = path.join(rootDir, rel);
      if (!isRegularFileInside(realRoot, abs)) continue;
      const res = spawnSync("git", ["show", `${resolvedBaseRef}:${pathOnBase(rel)}`], {
        cwd: rootDir,
        encoding: "buffer",
        maxBuffer: MAX_BASE_FILE_BYTES,
      });
      if (res.status !== 0 || !res.stdout) continue;
      const head = fs.readFileSync(abs);
      swapped.push({ abs, head });
      fs.writeFileSync(abs, res.stdout);
      staged.push(rel);
    }
    outcome = { ok: true, value: scan(staged, pathOnBase) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const unrestored = swapped.filter((file) => !restoreContent(file)).map(({ abs }) => abs);
  if (unrestored.length > 0) {
    throw new Error(`failed to restore head content after the base scan: ${unrestored.join(", ")}`);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
