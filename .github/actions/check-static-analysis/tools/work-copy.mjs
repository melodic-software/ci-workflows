import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { isRealFolder, linkInstalledPackages } from "./dependency-links.mjs";
import { gitOutput, listRepoEntries, repoPrefix } from "./git-files.mjs";
import { withEnclosingFolders } from "./knip-package-roots.mjs";
import { withTemporaryFolder } from "./temporary-folders.mjs";

const PACKAGE_FOLDERS = ["--exclude=node_modules", "--exclude=.venv"];
const NOT_TRACKED = ["--others", "--exclude-standard", ...PACKAGE_FOLDERS];
const EXCLUDE_FILE = path.join("info", "exclude");

const NEVER_OVER_ANOTHER = fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL;

const isInside = (folder, abs) => abs === folder || abs.startsWith(`${folder}${path.sep}`);

const askGit = (cwd, ...args) =>
  gitOutput(cwd, ["rev-parse", "--path-format=absolute", ...args]).replace(/\n$/u, "");

const listFiles = (top, ...options) =>
  gitOutput(top, ["ls-files", "-z", ...options])
    .split("\0")
    .filter((file) => file !== "");

function listContent(top, isRepository) {
  if (!isRepository) return listRepoEntries(top).repoFiles;
  return [
    ...listFiles(top, "--cached", "--recurse-submodules"),
    ...listFiles(top, ...NOT_TRACKED),
    ...listFiles(top, ...NOT_TRACKED, "--ignored", "--directory"),
  ];
}

function linkInCopy({ top, copyTop }, file, target) {
  const pointsTo = path.resolve(path.dirname(path.join(top, file)), target);
  if (!isInside(top, pointsTo)) return pointsTo;
  return path.isAbsolute(target) ? path.join(copyTop, path.relative(top, pointsTo)) : target;
}

function copyFile(place, file) {
  const source = path.join(place.top, file);
  const target = path.join(place.copyTop, file);
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    fs.symlinkSync(linkInCopy(place, file, fs.readlinkSync(source)), target);
  } else if (stat?.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
  } else if (stat?.isFile()) {
    fs.copyFileSync(source, target, NEVER_OVER_ANOTHER);
  }
}

function createFolderMaker({ top, copyTop }) {
  const made = new Map();
  return (folder) => {
    if (!made.has(folder)) {
      const isReal = isRealFolder(top, folder);
      if (isReal) fs.mkdirSync(path.join(copyTop, folder), { recursive: true });
      made.set(folder, isReal);
    }
    return made.get(folder);
  };
}

const listFoldersAbove = (file) => withEnclosingFolders(path.posix.dirname(file)).slice(0, -1);

function copyContent(place, files) {
  const makeFolder = createFolderMaker(place);
  const listed = new Set(files);
  const isInListedFolder = (file) =>
    listFoldersAbove(file).some((folder) => listed.has(`${folder}/`));
  for (const file of listed) {
    if (isInListedFolder(file) || !makeFolder(path.posix.dirname(file))) continue;
    if (file.endsWith("/")) {
      linkInstalledPackages(path.join(place.top, file), path.join(place.copyTop, file));
    } else {
      copyFile(place, file);
    }
  }
}

function fillIndex({ top, copyTop }, gitFolder, commonFolder) {
  const { status, stderr } = spawnSync("git", ["update-index", "-z", "--index-info"], {
    cwd: copyTop,
    input: gitOutput(top, ["ls-files", "--stage", "-z"]),
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_COMMON_DIR: commonFolder,
      GIT_DIR: gitFolder,
      GIT_INDEX_FILE: path.join(gitFolder, "index"),
      GIT_WORK_TREE: copyTop,
    },
  });
  if (status !== 0) throw new Error(`git could not list the files of the copy: ${stderr.trim()}`);
}

function addGitFolder(place) {
  const { top, copyTop } = place;
  const gitFolder = path.join(copyTop, ".git");
  const commonFolder = askGit(top, "--git-common-dir");
  const exclude = path.join(commonFolder, EXCLUDE_FILE);
  fs.mkdirSync(path.join(gitFolder, path.dirname(EXCLUDE_FILE)), { recursive: true });
  fs.copyFileSync(askGit(top, "--git-path", "HEAD"), path.join(gitFolder, "HEAD"));
  fs.writeFileSync(path.join(gitFolder, "commondir"), `${commonFolder}\n`);
  if (fs.existsSync(exclude)) fs.copyFileSync(exclude, path.join(gitFolder, EXCLUDE_FILE));
  fillIndex(place, gitFolder, commonFolder);
}

function assertNoLinkedFolder(rootDir, file) {
  const folders = path.posix.dirname(file).split("/");
  for (const depth of folders.keys()) {
    const folder = folders.slice(0, depth + 1).join("/");
    if (folder === ".") continue;
    const stat = fs.lstatSync(path.join(rootDir, folder), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new Error(
        `${folder} is a symbolic link, so ${file} cannot be put back as the base branch has it. Fix: commit ${folder} as a folder`,
      );
    }
  }
}

function openLinkedFolders({ top, copyTop }, file) {
  for (const folder of listFoldersAbove(file).reverse()) {
    const inCopy = path.join(copyTop, folder);
    const isLink = fs.lstatSync(inCopy, { throwIfNoEntry: false })?.isSymbolicLink();
    if (!isLink || !isRealFolder(top, folder)) continue;
    fs.unlinkSync(inCopy);
    linkInstalledPackages(path.join(top, folder), inCopy);
  }
}

function putEntry({ top, copyTop, prefix }, { file, content, link }) {
  const copyDir = path.join(copyTop, prefix);
  openLinkedFolders({ top, copyTop }, path.posix.join(prefix, file));
  assertNoLinkedFolder(copyDir, file);
  const abs = path.join(copyDir, file);
  fs.rmSync(abs, { recursive: true, force: true });
  if (content === null) return;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (link === undefined) fs.writeFileSync(abs, content);
  else fs.symlinkSync(linkInCopy({ top, copyTop }, path.posix.join(prefix, file), link), abs);
}

const removalsFirst = (one, other) => Number(other.content === null) - Number(one.content === null);

export function namePathsOf(rootDir, copyDir, run) {
  try {
    return run();
  } catch (error) {
    if (!error.message.includes(copyDir)) throw error;
    throw new Error(error.message.replaceAll(copyDir, rootDir), { cause: error });
  }
}

export function withWorkCopy(rootDir, entries, run) {
  return withTemporaryFolder("copy", (folder) => {
    const prefix = repoPrefix(rootDir);
    const isRepository = prefix !== null;
    const top = isRepository ? askGit(rootDir, "--show-toplevel") : fs.realpathSync(rootDir);
    const place = {
      top: path.resolve(top),
      copyTop: path.join(folder, "tree"),
      prefix: prefix ?? "",
    };
    const copyDir = path.join(place.copyTop, place.prefix);
    fs.mkdirSync(copyDir, { recursive: true });
    copyContent(place, listContent(top, isRepository));
    if (isRepository) addGitFolder(place);
    for (const entry of entries.toSorted(removalsFirst)) putEntry(place, entry);
    const withoutSlash = path.resolve(copyDir);
    return namePathsOf(rootDir, withoutSlash, () => run(withoutSlash, place.copyTop));
  });
}
