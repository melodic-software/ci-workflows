/**
 * Shared git file-listing, base-ref resolution, and snapshot staging for `check-static-analysis`
 * so multi-tool batches share one `git ls-files`, one `git diff`, and one base-ref resolution.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeFindingPath } from "#factory-core/checks";

export const SKIP_DIRS_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__|__pycache__|\.venv|\.git)\//u;
export const LOCKFILE_PATTERN =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|uv\.lock|poetry\.lock|requirements[^/]*\.txt|packages\.lock\.json|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|build\.gradle(?:\.kts)?)$/u;
export const JS_TS_PATTERN = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/u;
export const PY_PATTERN = /\.py$/u;

/**
 * List tracked repository files via `git ls-files -z`, falling back to a recursive walk.
 * @param {string} rootDir
 * @returns {string[]}
 */
export function listRepoFiles(rootDir) {
  const res = spawnSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status === 0 && res.stdout) {
    return res.stdout
      .toString("utf8")
      .split("\0")
      .filter((p) => p.length > 0 && fs.existsSync(path.join(rootDir, p)));
  }
  /** @type {string[]} */
  const out = [];
  /** @param {string} relDir */
  const walk = (relDir) => {
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (SKIP_DIRS_PATTERN.test(`${rel}/`)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk("");
  return out;
}

/**
 * Resolve `rawBaseRef` preferring the fetched remote-tracking ref (`refs/remotes/origin/<ref>`)
 * before bare `<ref>` so detached PR checkouts compare against the fetched base branch.
 * @param {string} rootDir
 * @param {string} rawBaseRef
 * @returns {string}
 */
export function resolveGitBaseRef(rootDir, rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  const candidates = trimmed.startsWith("refs/")
    ? [trimmed]
    : [`refs/remotes/origin/${trimmed}`, `origin/${trimmed}`, trimmed];
  for (const candidate of candidates) {
    const check = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      { cwd: rootDir, stdio: "ignore" },
    );
    if (check.status === 0) return candidate;
  }
  return "";
}

/**
 * Return changed file paths relative to `resolvedBaseRef`, or `null` if unset/unresolvable.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @returns {string[] | null}
 */
export function listChangedFiles(rootDir, resolvedBaseRef) {
  if (!resolvedBaseRef) return null;
  const diff = spawnSync(
    "git",
    ["diff", "--name-only", "-z", resolvedBaseRef],
    {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (diff.status !== 0 || !diff.stdout) return null;
  return diff.stdout
    .toString("utf8")
    .split("\0")
    .map((entry) => normalizeFindingPath(entry))
    .filter((entry) => entry.length > 0);
}

/**
 * Materialize `resolvedBaseRef` snapshots of `files` into a temporary directory.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {readonly string[]} files
 */
export function stageBaseSnapshots(rootDir, resolvedBaseRef, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-sa-base-"));
  return {
    tmpDir,
    staged: writeBaseFiles(rootDir, resolvedBaseRef, files, tmpDir),
  };
}

/**
 * Mirror the tracked working-tree files the head scan reads into a temporary directory
 * and overlay the `resolvedBaseRef` content of `files`, so the base scan sees the same
 * config globs, `extends` chains and sibling modules and differs only in `files`.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {readonly string[]} files
 */
export function stageBaseMirror(rootDir, resolvedBaseRef, files) {
  const res = spawnSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error(
      `git ls-files failed staging the base mirror: ${(res.stderr?.toString("utf8") || "").trim() || `status ${res.status}`}`,
    );
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-sa-base-"));
  try {
    const realTmpDir = fs.realpathSync(tmpDir);
    const tracked = new Set(
      res.stdout
        .toString("utf8")
        .split("\0")
        .filter((p) => p.length > 0),
    );
    for (const rel of tracked) {
      const src = path.join(rootDir, rel);
      let stat;
      try {
        stat = fs.lstatSync(src);
      } catch {
        continue;
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) continue;
      const dest = path.join(tmpDir, rel);
      if (!prepareDestination(dest, realTmpDir)) continue;
      if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dest);
      else fs.copyFileSync(src, dest);
    }
    return {
      tmpDir,
      staged: writeBaseFiles(rootDir, resolvedBaseRef, files, tmpDir),
    };
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Create the parent directories of `dest` and remove any entry at `dest`, unless an
 * existing ancestor resolves outside `realRoot` (a symlink escaping the mirror).
 * @param {string} dest
 * @param {string} realRoot
 * @returns {boolean}
 */
function prepareDestination(dest, realRoot) {
  let existing = path.dirname(dest);
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const realExisting = fs.realpathSync(existing);
  if (
    realExisting !== realRoot &&
    !realExisting.startsWith(`${realRoot}${path.sep}`)
  ) {
    return false;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });
  return true;
}

/**
 * Write the `resolvedBaseRef` content of each of `files` under `destDir`, returning the
 * paths that exist on the base ref.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {readonly string[]} files
 * @param {string} destDir
 * @returns {string[]}
 */
function writeBaseFiles(rootDir, resolvedBaseRef, files, destDir) {
  const realDestDir = fs.realpathSync(destDir);
  /** @type {string[]} */
  const staged = [];
  for (const rel of files) {
    const res = spawnSync("git", ["show", `${resolvedBaseRef}:${rel}`], {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
    });
    if (res.status !== 0 || !res.stdout) continue;
    const dest = path.join(destDir, rel);
    if (!prepareDestination(dest, realDestDir)) continue;
    fs.writeFileSync(dest, res.stdout);
    staged.push(rel);
  }
  return staged;
}

/**
 * Build a shared repository snapshot computing `resolveGitBaseRef`, `git ls-files`,
 * `git diff --name-only`, and lazy `git ls-tree` at most once per invocation.
 * @param {string} rootDir
 * @param {string} rawBaseRef
 */
export function createRepoSnapshot(rootDir, rawBaseRef) {
  const resolvedBaseRef = resolveGitBaseRef(rootDir, rawBaseRef);
  const repoFiles = listRepoFiles(rootDir).filter(
    (p) => !SKIP_DIRS_PATTERN.test(p),
  );
  const changedAll = listChangedFiles(rootDir, resolvedBaseRef);
  /** @type {string[] | null} */
  let cachedBaseTree = null;

  /**
   * List tracked files present on `resolvedBaseRef` matching `predicate`.
   * @param {(relPath: string) => boolean} predicate
   * @returns {string[]}
   */
  const listBaseTreeFiles = (predicate) => {
    if (!resolvedBaseRef) return [];
    if (cachedBaseTree === null) {
      const res = spawnSync(
        "git",
        ["ls-tree", "-r", "--name-only", "-z", resolvedBaseRef],
        { cwd: rootDir, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
      );
      cachedBaseTree =
        res.status === 0 && res.stdout
          ? res.stdout
              .toString("utf8")
              .split("\0")
              .filter((p) => p.length > 0 && !SKIP_DIRS_PATTERN.test(p))
          : [];
    }
    return cachedBaseTree.filter(predicate);
  };

  return { resolvedBaseRef, repoFiles, changedAll, listBaseTreeFiles };
}
