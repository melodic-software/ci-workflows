import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { normalizeFindingPath } from "#automation-core/checks";

import { withTemporaryFolder } from "./temporary-folders.mjs";

export const LINK_MODE = "120000";
const NEVER_COMMITTED = [".git", "node_modules"];
const MAX_GIT_LISTING_BYTES = 16 * 1024 * 1024;

function collectWalkFiles(rootDir, relDir, out) {
  const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (NEVER_COMMITTED.includes(entry.name)) continue;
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

export function listRepoEntries(rootDir, env = process.env) {
  const res = spawnSync("git", ["ls-files", "-s", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    env,
    maxBuffer: MAX_GIT_LISTING_BYTES,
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

export function gitOutput(rootDir, args, env = process.env) {
  const res = spawnSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    env,
    maxBuffer: MAX_GIT_LISTING_BYTES,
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

const INDEX_PATH = ["rev-parse", "--path-format=absolute", "--git-path", "index"];

function addNewFiles(rootDir, newFilesList, env) {
  const args = ["--literal-pathspecs", "add", "--intent-to-add", "--pathspec-file-nul"];
  gitOutput(rootDir, [...args, `--pathspec-from-file=${newFilesList}`], env);
}

export function withOwnIndex(rootDir, newFilesList, run) {
  if (repoPrefix(rootDir) === null) return run(process.env);
  return withTemporaryFolder("index", (folder) => {
    const index = gitOutput(rootDir, INDEX_PATH).replace(/\n$/u, "");
    const ownIndex = path.join(folder, "index");
    if (fs.existsSync(index)) fs.cpSync(index, ownIndex, { preserveTimestamps: true });
    const env = { ...process.env, GIT_INDEX_FILE: ownIndex };
    if (newFilesList) addNewFiles(rootDir, newFilesList, { ...env, GIT_OBJECT_DIRECTORY: folder });
    return run(env);
  });
}

export function listChangesInIndex(rootDir, diffBaseRef, env) {
  const renames = new Map();
  if (!diffBaseRef) return { changedAll: null, renames };
  const args = ["diff", "--name-status", "--find-renames", "-z", diffBaseRef];
  const fields = gitOutput(rootDir, args, env).split("\0").values();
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

export const listChanges = (rootDir, diffBaseRef) =>
  withOwnIndex(rootDir, undefined, (env) => listChangesInIndex(rootDir, diffBaseRef, env));

export function repoPrefix(rootDir) {
  const res = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: rootDir, encoding: "utf8" });
  return res.status === 0 ? res.stdout.replace(/\n$/u, "") : null;
}
