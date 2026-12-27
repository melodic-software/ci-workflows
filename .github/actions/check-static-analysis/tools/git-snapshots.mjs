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
export const AST_GREP_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx|pyi?|go|cs|sh|bash)$/u;
export const TY_PATTERN = /\.pyi?$/u;
export const RUFF_PATTERN = /\.(?:pyi?|ipynb)$/u;
export const GO_PATTERN = /\.go$/u;
export const GO_MODULE_PATTERN = /(?:^|\/)go\.(?:mod|sum)$/u;
export const DOCKERFILE_PATTERN = /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|[^/]+\.[Dd]ockerfile)$/u;
export const YAML_PATTERN = /\.ya?ml$/u;
export const TOML_PATTERN = /\.toml$/u;

function collectWalkFiles(rootDir, relDir, out) {
  const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (SKIP_DIRS_PATTERN.test(`${rel}/`)) continue;
    if (entry.isDirectory()) collectWalkFiles(rootDir, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
}

function parseStagedGitEntry(entry) {
  const tab = entry.indexOf("\t");
  if (tab === -1) return null;
  const rel = entry.slice(tab + 1);
  if (rel.length === 0) return null;
  return { mode: entry.slice(0, entry.indexOf(" ")), rel };
}

function collectStagedRepoEntries(rootDir, rawStdout) {
  const repoFiles = [];
  const symlinkFiles = [];
  for (const entry of rawStdout.toString("utf8").split("\0")) {
    const parsed = parseStagedGitEntry(entry);
    if (!parsed) continue;
    const abs = path.join(rootDir, parsed.rel);
    if (
      parsed.mode === LINK_MODE &&
      fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      symlinkFiles.push(parsed.rel);
    }
    if (fs.existsSync(abs)) {
      repoFiles.push(parsed.rel);
    }
  }
  return { repoFiles, symlinkFiles };
}

function listRepoEntries(rootDir) {
  const res = spawnSync("git", ["ls-files", "-s", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status === 0 && res.stdout) {
    return collectStagedRepoEntries(rootDir, res.stdout);
  }
  const repoFiles = [];
  collectWalkFiles(rootDir, "", repoFiles);
  return { repoFiles, symlinkFiles: [] };
}

export function listRepoFiles(rootDir) {
  return listRepoEntries(rootDir).repoFiles;
}

export function normalizeBaseBranchName(rawBaseRef) {
  const trimmed = String(rawBaseRef || "").trim();
  if (!trimmed) return "";
  return trimmed.startsWith("refs/heads/") ? trimmed.slice("refs/heads/".length) : trimmed;
}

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
    const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], {
      cwd: rootDir,
      stdio: "ignore",
    });
    if (check.status === 0) return candidate;
  }
  return "";
}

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
  const secondParent = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^2^{commit}"], {
    cwd: rootDir,
    stdio: "ignore",
  });
  if (secondParent.status === 0) {
    const firstParent = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^1^{commit}"], {
      cwd: rootDir,
      encoding: "utf8",
    });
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
    throw new Error(`git ${args.join(" ")} failed: ${res.error?.message ?? res.stderr.trim()}`);
  }
  return res.stdout;
}

export function listIgnoredTrackedFiles(rootDir, ignoreFile = ".gitignore") {
  return gitOutput(rootDir, [
    "ls-files",
    "--cached",
    "--ignored",
    `--exclude-per-directory=${ignoreFile}`,
    "-z",
  ])
    .split("\0")
    .filter((file) => file !== "");
}

export function listChanges(rootDir, diffBaseRef) {
  const renames = new Map();
  if (!diffBaseRef) return { changedAll: null, renames };
  const fields = gitOutput(rootDir, ["diff", "--name-status", "--find-renames", "-z", diffBaseRef])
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

export function repoPrefix(rootDir) {
  const res = spawnSync("git", ["rev-parse", "--show-prefix"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  return res.status === 0 ? res.stdout.replace(/\n$/u, "") : null;
}

export const BASE_FILE_UNREADABLE = Symbol("base file unreadable");

const LINK_MODE = "120000";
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

export function stageBaseSnapshots(rootDir, resolvedBaseRef, files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-base-"));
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

export const DEFERRED_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);
let signalsDeferred = false;

export function deferTerminationSignals() {
  if (signalsDeferred) return;
  signalsDeferred = true;
  for (const signal of DEFERRED_SIGNALS) {
    process.on(signal, () => process.exit(128 + os.constants.signals[signal]));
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
        maxBuffer: 8 * 1024 * 1024,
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

function assertNotBareRepository(rootDir) {
  const finds = (...config) =>
    spawnSync("git", [...config, "rev-parse", "--git-dir"], {
      cwd: rootDir,
      stdio: "ignore",
    }).status === 0;
  if (finds() && !finds("-c", "safe.bareRepository=explicit")) {
    throw new Error("the root directory is a bare git repository");
  }
}

function buildRepoSnapshot(rootDir, data) {
  const {
    baseRef,
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    symlinkFiles = [],
    changedAll,
    renames,
  } = data;
  let cachedBaseTree = null;

  const listBaseTreeFiles = (predicate) => {
    if (!diffBaseRef) return [];
    if (cachedBaseTree === null) {
      cachedBaseTree = gitOutput(rootDir, ["ls-tree", "-r", "--name-only", "-z", diffBaseRef])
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
    baseRef,
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    symlinkFiles,
    changedAll,
    renames,
    atCurrentPaths,
    listBaseTreeFiles,
    ...(typeof data.hasChangedSettings === "boolean"
      ? { hasChangedSettings: data.hasChangedSettings }
      : {}),
  };
}

export function serializeRepoSnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    baseRef: snapshot.baseRef,
    resolvedBaseRef: snapshot.resolvedBaseRef,
    diffBaseRef: snapshot.diffBaseRef,
    repoFiles: snapshot.repoFiles,
    symlinkFiles: snapshot.symlinkFiles ?? [],
    changedAll: snapshot.changedAll,
    renames: [...snapshot.renames.entries()],
    hasChangedSettings: Boolean(snapshot.hasChangedSettings),
  };
}

export function hydrateRepoSnapshot(rootDir, serialized) {
  if (!serialized) return null;
  return buildRepoSnapshot(rootDir, {
    ...serialized,
    renames: new Map(serialized.renames),
  });
}

export function createRepoSnapshot(rootDir, rawBaseRef) {
  assertNotBareRepository(rootDir);
  const resolvedBaseRef = resolveGitBaseRef(rootDir, rawBaseRef);
  const diffBaseRef = resolveDiffBaseRef(rootDir, resolvedBaseRef);
  const entries = listRepoEntries(rootDir);
  const repoFiles = entries.repoFiles.filter((p) => !SKIP_DIRS_PATTERN.test(p));
  const symlinkFiles = entries.symlinkFiles.filter((p) => !SKIP_DIRS_PATTERN.test(p));
  const { changedAll, renames } = listChanges(rootDir, diffBaseRef);
  return buildRepoSnapshot(rootDir, {
    baseRef: normalizeBaseBranchName(rawBaseRef),
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    symlinkFiles,
    changedAll,
    renames,
  });
}
