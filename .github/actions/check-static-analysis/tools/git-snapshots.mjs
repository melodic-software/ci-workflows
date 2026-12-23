/**
 * Shared git file-listing, base-ref resolution, and snapshot staging for `check-static-analysis`
 * so multi-tool batches share one `git ls-files`, one `git diff`, and one base-ref resolution.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeFindingPath } from "#automation-core/checks";

export const SKIP_DIRS_PATTERN =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__|__pycache__|\.venv|\.git)\//u;
export const LOCKFILE_PATTERN =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.mod|go\.sum|uv\.lock|poetry\.lock|requirements[^/]*\.txt|packages\.lock\.json|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|build\.gradle(?:\.kts)?)$/u;
export const JS_TS_PATTERN = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/u;
export const AST_GREP_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
export const PY_PATTERN = /\.py$/u;
export const GO_PATTERN = /\.go$/u;
export const GO_MODULE_PATTERN = /(?:^|\/)go\.(?:mod|sum)$/u;
export const DOCKERFILE_PATTERN =
  /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|[^/]+\.[Dd]ockerfile)$/u;
export const YAML_PATTERN = /\.ya?ml$/u;
export const TOML_PATTERN = /\.toml$/u;

/**
 * List tracked repository files via `git ls-files -z`, falling back to a recursive walk.
 * @param {string} rootDir
 * @returns {string[]}
 */
function collectWalkFiles(rootDir, relDir, out) {
  const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (SKIP_DIRS_PATTERN.test(`${rel}/`)) continue;
    if (entry.isDirectory()) collectWalkFiles(rootDir, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
}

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
  collectWalkFiles(rootDir, "", out);
  return out;
}

/**
 * Strip a leading `refs/heads/` prefix (as passed by `merge_group.base_ref`) to
 * recover the branch name; other refs and bare branch names pass through.
 * @param {string} rawBaseRef
 * @returns {string}
 */
export function normalizeBaseBranchName(rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("refs/heads/")
    ? trimmed.slice("refs/heads/".length)
    : trimmed;
}

/**
 * Resolve `rawBaseRef` preferring the fetched remote-tracking ref (`refs/remotes/origin/<ref>`)
 * before bare `<ref>` so detached PR and merge_group checkouts compare against the fetched base branch.
 * @param {string} rootDir
 * @param {string} rawBaseRef
 * @returns {string}
 */
export function resolveGitBaseRef(rootDir, rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  const normalized = normalizeBaseBranchName(trimmed);
  if (!normalized) return "";
  const candidates =
    trimmed.startsWith("refs/") && !trimmed.startsWith("refs/heads/")
      ? [trimmed]
      : [
          `refs/remotes/origin/${normalized}`,
          `origin/${normalized}`,
          normalized,
          ...(trimmed.startsWith("refs/heads/") ? [trimmed] : []),
        ];
  for (const candidate of candidates) {
    const check = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      {
        cwd: rootDir,
        stdio: "ignore",
      },
    );
    if (check.status === 0) return candidate;
  }
  return "";
}

/**
 * Resolve the commit to diff against and read baseline snapshots from:
 * 1. `git merge-base <resolvedBaseRef> HEAD` when the two commits share history.
 * 2. `HEAD^1` when `merge-base` has no common ancestor (e.g. a shallow clone of a
 *    synthetic PR merge commit) and `HEAD` is a merge commit (`HEAD^2` exists).
 * 3. `resolvedBaseRef` otherwise (preserving fail-closed behavior on single-commit grafts
 *    or unrelated histories).
 *
 * Policy and trust-gate files must continue to be read from `resolvedBaseRef`.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @returns {string}
 */
export function resolveDiffBaseRef(rootDir, resolvedBaseRef) {
  if (!resolvedBaseRef) return "";
  const mergeBase = spawnSync("git", ["merge-base", resolvedBaseRef, "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  if (mergeBase.status === 0) {
    const sha = mergeBase.stdout.trim();
    if (sha) return sha;
  }
  const secondParent = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", "HEAD^2^{commit}"],
    { cwd: rootDir, stdio: "ignore" },
  );
  if (secondParent.status === 0) {
    const firstParent = spawnSync(
      "git",
      ["rev-parse", "--verify", "--quiet", "HEAD^1^{commit}"],
      { cwd: rootDir, encoding: "utf8" },
    );
    if (firstParent.status === 0) {
      const sha = firstParent.stdout.trim();
      if (sha) return sha;
    }
  }
  return resolvedBaseRef;
}

function gitOutput(rootDir, args) {
  const res = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${res.error?.message ?? res.stderr.trim()}`,
    );
  }
  return res.stdout;
}

export function listIgnoredTrackedFiles(rootDir) {
  return gitOutput(rootDir, [
    "ls-files",
    "--cached",
    "--ignored",
    "--exclude-per-directory=.gitignore",
    "-z",
  ])
    .split("\0")
    .filter((file) => file !== "");
}

/**
 * The changed file paths against `diffBaseRef`, or `null` without one, and the renamed
 * files among them as a map from the base path to the current path.
 * @param {string} rootDir
 * @param {string} diffBaseRef
 * @returns {{ changedAll: string[] | null; renames: Map<string, string> }}
 */
export function listChanges(rootDir, diffBaseRef) {
  const renames = new Map();
  if (!diffBaseRef) return { changedAll: null, renames };
  const fields = gitOutput(rootDir, [
    "diff",
    "--name-status",
    "--find-renames",
    "-z",
    diffBaseRef,
  ])
    .split("\0")
    .values();
  const changedAll = [];
  for (const status of fields) {
    if (status === "") break;
    const nextPath = () => normalizeFindingPath(fields.next().value);
    const basePath = nextPath();
    const isRename = status.startsWith("R");
    const currentPath = isRename ? nextPath() : basePath;
    if (isRename) renames.set(basePath, currentPath);
    changedAll.push(currentPath);
  }
  return { changedAll, renames };
}

/**
 * `rootDir` relative to the repository root, with a trailing slash unless it is the root,
 * or `null` when git can't tell.
 * @param {string} rootDir
 * @returns {string | null}
 */
export function repoPrefix(rootDir) {
  const res = spawnSync("git", ["rev-parse", "--show-prefix"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  return res.status === 0 ? res.stdout.replace(/\n$/u, "") : null;
}

/** Returned by {@link readBaseFile} when the base entry can't be read as a regular file. */
export const BASE_FILE_UNREADABLE = Symbol("base file unreadable");

const LINK_MODE = "120000";
const FOLDER_MODE = "040000";
const SUBMODULE_MODE = "160000";

export function readBaseEntry(rootDir, baseRef, relPath) {
  const tree = spawnSync(
    "git",
    [
      "ls-tree",
      "-z",
      "--full-tree",
      baseRef,
      "--",
      relPath.replace(/\/+$/u, ""),
    ],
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
  return mode === LINK_MODE
    ? { link: blob.stdout.toString("utf8") }
    : { content: blob.stdout };
}

/**
 * The bytes of the regular file `relPath` (repository-root relative) on `baseRef`, `null`
 * when it is absent there, or {@link BASE_FILE_UNREADABLE} when it is not a regular file
 * or git can't read it.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} relPath
 * @returns {Buffer | null | typeof BASE_FILE_UNREADABLE}
 */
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
  return one instanceof Buffer && other instanceof Buffer
    ? one.equals(other)
    : one === other;
}

/**
 * The bytes of the regular file `relPath` (repository-root relative) on `baseRef`, or
 * `null` when it is absent there, is not a regular file, or can't be read.
 * @param {string} rootDir
 * @param {string} baseRef
 * @param {string} relPath
 * @returns {Buffer | null}
 */
export function baseFile(rootDir, baseRef, relPath) {
  const content = readBaseFile(rootDir, baseRef, relPath);
  return content === BASE_FILE_UNREADABLE ? null : content;
}

/**
 * Materialize `resolvedBaseRef` snapshots of `files` into a temporary directory.
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {readonly string[]} files
 */
export function stageBaseSnapshots(rootDir, resolvedBaseRef, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-base-"));
  /** @type {string[]} */
  const staged = [];
  for (const rel of files) {
    const res = spawnSync("git", ["show", `${resolvedBaseRef}:${rel}`], {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-base-"));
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
        `git ${args[0]} could not copy the base revision ${baseRef}: ${res.error?.message ?? res.stderr.trim()}`,
      );
    }
    return res.stdout;
  };
  try {
    const rootPrefix = git("rev-parse", "--show-prefix").replace(/\n$/u, "");
    git("read-tree", baseRef);
    git("checkout-index", "--all", `--prefix=${treeDir}/`);
    return scan(path.join(treeDir, rootPrefix));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const DEFERRED_SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
let signalsDeferred = false;

/**
 * Keep a termination signal from killing the process while files are swapped: the run is
 * synchronous, so the handler only fires after the swap has been restored.
 */
export function deferTerminationSignals() {
  if (signalsDeferred) return;
  signalsDeferred = true;
  for (const signal of DEFERRED_SIGNALS) {
    process.on(signal, () => process.exit(128 + os.constants.signals[signal]));
  }
}

/**
 * Write the `resolvedBaseRef` content of `files` over the checkout, run `scan` on the
 * swapped paths, then restore the head bytes, so the base scan sees the same config,
 * ignored files and `node_modules` as the head scan. Files that are absent on the base
 * ref, not regular files, or resolve outside `rootDir` are left alone and not scanned.
 * `renames` maps the base path of a renamed file to its current path.
 * Throws if any file cannot be restored to its head content.
 * @template T
 * @param {string} rootDir
 * @param {string} resolvedBaseRef
 * @param {readonly string[]} files
 * @param {ReadonlyMap<string, string>} renames
 * @param {(staged: string[], pathOnBase: (file: string) => string) => T} scan
 * @returns {T}
 */
export function withBaseContentInPlace(
  rootDir,
  resolvedBaseRef,
  files,
  renames,
  scan,
) {
  const basePaths = new Map(
    [...renames].map(([basePath, currentPath]) => [currentPath, basePath]),
  );
  const pathOnBase = (file) => basePaths.get(file) ?? file;
  const realRoot = fs.realpathSync(rootDir);
  /** @type {{ abs: string; head: Buffer }[]} */
  const swapped = [];
  /** @type {string[]} */
  const staged = [];
  deferTerminationSignals();
  /** @type {{ ok: true; value: T } | { ok: false; error: unknown }} */
  let outcome;
  try {
    for (const rel of files) {
      const abs = path.join(rootDir, rel);
      const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const realParent = fs.realpathSync(path.dirname(abs));
      if (
        realParent !== realRoot &&
        !realParent.startsWith(`${realRoot}${path.sep}`)
      ) {
        continue;
      }
      const res = spawnSync(
        "git",
        ["show", `${resolvedBaseRef}:${pathOnBase(rel)}`],
        {
          cwd: rootDir,
          encoding: "buffer",
          maxBuffer: 8 * 1024 * 1024,
        },
      );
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
  /** @type {string[]} */
  const unrestored = [];
  for (const { abs, head } of swapped) {
    try {
      fs.writeFileSync(abs, head);
      if (!fs.readFileSync(abs).equals(head)) unrestored.push(abs);
    } catch {
      unrestored.push(abs);
    }
  }
  if (unrestored.length > 0) {
    throw new Error(
      `failed to restore head content after the base scan: ${unrestored.join(", ")}`,
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * Throw when git would read `rootDir` as a bare repository of its own, which a directory
 * with a committed `HEAD`, `objects` and `refs` looks like, instead of as part of the
 * checkout, because its refs and files would stand in for the checkout's.
 * @param {string} rootDir
 */
function assertNotBareRepository(rootDir) {
  /** @param {string[]} config */
  const finds = (...config) =>
    spawnSync("git", [...config, "rev-parse", "--git-dir"], {
      cwd: rootDir,
      stdio: "ignore",
    }).status === 0;
  if (finds() && !finds("-c", "safe.bareRepository=explicit")) {
    throw new Error("the root directory is a bare git repository");
  }
}

/**
 * Build a shared repository snapshot computing `resolveGitBaseRef`, `git ls-files`,
 * `git diff --name-status`, and lazy `git ls-tree` at most once per invocation.
 * @param {string} rootDir
 * @param {string} rawBaseRef
 */
export function createRepoSnapshot(rootDir, rawBaseRef) {
  assertNotBareRepository(rootDir);
  const resolvedBaseRef = resolveGitBaseRef(rootDir, rawBaseRef);
  const diffBaseRef = resolveDiffBaseRef(rootDir, resolvedBaseRef);
  const repoFiles = listRepoFiles(rootDir).filter(
    (p) => !SKIP_DIRS_PATTERN.test(p),
  );
  const { changedAll, renames } = listChanges(rootDir, diffBaseRef);
  /** @type {string[] | null} */
  let cachedBaseTree = null;

  /**
   * List tracked files present on `diffBaseRef` matching `predicate`.
   * @param {(relPath: string) => boolean} predicate
   * @returns {string[]}
   */
  const listBaseTreeFiles = (predicate) => {
    if (!diffBaseRef) return [];
    if (cachedBaseTree === null) {
      cachedBaseTree = gitOutput(rootDir, [
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        diffBaseRef,
      ])
        .split("\0")
        .filter((p) => p.length > 0 && !SKIP_DIRS_PATTERN.test(p));
    }
    return cachedBaseTree.filter(predicate);
  };

  const atCurrentPaths = (baseFindings) =>
    baseFindings.map((item) => ({
      ...item,
      file: renames.get(item.file) ?? item.file,
    }));

  return {
    baseRef: normalizeBaseBranchName(rawBaseRef),
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    changedAll,
    renames,
    atCurrentPaths,
    listBaseTreeFiles,
  };
}
