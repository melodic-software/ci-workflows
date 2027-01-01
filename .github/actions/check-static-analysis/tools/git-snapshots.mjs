import { spawnSync } from "node:child_process";

import { gitOutput, listChangesInIndex, listRepoEntries, withOwnIndex } from "./git-files.mjs";
import { normalizeBaseBranchName, resolveDiffBaseRef, resolveGitBaseRef } from "./git-refs.mjs";

export * from "./base-content.mjs";
export * from "./base-files.mjs";
export {
  listChanges,
  listIgnoredTrackedFiles,
  listRepoFiles,
  repoPrefix,
} from "./git-files.mjs";
export * from "./git-refs.mjs";

function assertNotBareRepository(rootDir) {
  const finds = (...config) =>
    spawnSync("git", [...config, "rev-parse", "--git-dir"], { cwd: rootDir, stdio: "ignore" })
      .status === 0;
  if (finds() && !finds("-c", "safe.bareRepository=explicit")) {
    throw new Error("the root directory is a bare git repository");
  }
}

const skipFolders = (names) => (file) =>
  file
    .split("/")
    .slice(0, -1)
    .some((folder) => names.includes(folder));

function buildRepoSnapshot(rootDir, data) {
  const {
    baseRef,
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    symlinkFiles = [],
    changedAll,
    renames,
    skippedFolders,
  } = data;
  const isSkipped = skipFolders(skippedFolders);
  let cachedBaseTree = null;

  const listBaseTreeFiles = (predicate) => {
    if (!diffBaseRef) return [];
    if (cachedBaseTree === null) {
      cachedBaseTree = gitOutput(rootDir, ["ls-tree", "-r", "--name-only", "-z", diffBaseRef])
        .split("\0")
        .filter((p) => p.length > 0 && !isSkipped(p));
    }
    return cachedBaseTree.filter(predicate);
  };

  const atCurrentPaths = (baseFindings) =>
    baseFindings.map((item) => ({ ...item, file: renames.get(item.file) ?? item.file }));

  return {
    baseRef,
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    symlinkFiles,
    changedAll,
    renames,
    skippedFolders,
    isSkipped,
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
    skippedFolders: snapshot.skippedFolders,
    hasChangedSettings: Boolean(snapshot.hasChangedSettings),
  };
}

export function hydrateRepoSnapshot(rootDir, serialized) {
  if (!serialized) return null;
  return buildRepoSnapshot(rootDir, { ...serialized, renames: new Map(serialized.renames) });
}

export function createRepoSnapshot(
  rootDir,
  rawBaseRef,
  { skippedFolders = [], newFilesList } = {},
) {
  assertNotBareRepository(rootDir);
  const resolvedBaseRef = resolveGitBaseRef(rootDir, rawBaseRef);
  const diffBaseRef = resolveDiffBaseRef(rootDir, resolvedBaseRef);
  const { entries, changes } = withOwnIndex(rootDir, newFilesList, (env) => ({
    entries: listRepoEntries(rootDir, env),
    changes: listChangesInIndex(rootDir, diffBaseRef, env),
  }));
  const isSkipped = skipFolders(skippedFolders);
  const repoFiles = entries.repoFiles.filter((p) => !isSkipped(p));
  const symlinkFiles = entries.symlinkFiles.filter((p) => !isSkipped(p));
  return buildRepoSnapshot(rootDir, {
    baseRef: normalizeBaseBranchName(rawBaseRef),
    resolvedBaseRef,
    diffBaseRef,
    repoFiles,
    symlinkFiles,
    ...changes,
    skippedFolders,
  });
}
