import fs from "node:fs";
import path from "node:path";

import { isRealFolder, linkInstalledPackages } from "./dependency-links.mjs";
import { gitOutput, listRepoFiles, repoPrefix } from "./git-files.mjs";
import { withTemporaryFolder } from "./temporary-folders.mjs";

const PACKAGES_FOLDER = "node_modules";
const EXCLUDED = ["--exclude-standard", `--exclude=${PACKAGES_FOLDER}`];
const TRACKED = ["--cached", "--recurse-submodules"];
const UNTRACKED = ["--others", ...EXCLUDED];
const IGNORED = ["--ignored", "--directory", ...UNTRACKED];
const MAX_BYTES_IN_MEMORY = 8 * 1024 * 1024;
const IGNORE_FILE = /(?:^|\/)\.(?:git)?ignore$/u;
const GIT_STATE = /^(?:HEAD|index|sharedindex\..+)$/u;

const statOf = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

function listFiles(topFolder, options) {
  const names = gitOutput(topFolder, ["ls-files", "-z", ...options]).split("\0");
  return [...new Set(names.filter(Boolean).map((name) => name.replace(/\/$/u, "")))];
}

function copyGitState({ topFolder, copy }) {
  const askGit = (option) =>
    gitOutput(topFolder, ["rev-parse", "--path-format=absolute", option]).replace(/\n$/u, "");
  const [gitDir, commonDir] = ["--git-dir", "--git-common-dir"].map(askGit);
  const copiedGitDir = path.join(copy, ".git");
  fs.mkdirSync(copiedGitDir, { recursive: true });
  for (const name of fs.readdirSync(gitDir).filter((entry) => GIT_STATE.test(entry))) {
    fs.copyFileSync(path.join(gitDir, name), path.join(copiedGitDir, name));
  }
  fs.writeFileSync(path.join(copiedGitDir, "commondir"), `${commonDir}\n`);
  const info = path.join(commonDir, "info");
  if (fs.existsSync(info)) fs.symlinkSync(info, path.join(copiedGitDir, "info"), "junction");
}

function copyFile(from, to, { size, mode }) {
  if (size > MAX_BYTES_IN_MEMORY) fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  else fs.writeFileSync(to, fs.readFileSync(from), { mode });
}

function linkInCopy({ topFolder, copy }, file, target) {
  const pointsTo = path.resolve(path.dirname(path.join(topFolder, file)), target);
  const fromTop = path.relative(topFolder, pointsTo);
  if (fromTop.split(path.sep)[0] === ".." || path.isAbsolute(fromTop)) return pointsTo;
  return path.isAbsolute(target) ? path.join(copy, fromTop) : target;
}

function copyEntry(place, file) {
  const [from, to] = [place.topFolder, place.copy].map((folder) => path.join(folder, file));
  const stat = statOf(from);
  if (stat?.isSymbolicLink()) fs.symlinkSync(linkInCopy(place, file, fs.readlinkSync(from)), to);
  else if (stat?.isDirectory()) fs.symlinkSync(from, to, "junction");
  else if (stat?.isFile()) copyFile(from, to, stat);
}

function copyFiles(place, names) {
  for (const [folder, files] of Map.groupBy(names, path.posix.dirname)) {
    if (!isRealFolder(place.topFolder, folder)) continue;
    fs.mkdirSync(path.join(place.copy, folder), { recursive: true });
    for (const file of files) copyEntry(place, file);
  }
}

function linkIgnoredFiles(place, replacedFiles) {
  for (const ignored of listFiles(place.topFolder, IGNORED)) {
    const [from, to] = [place.topFolder, place.copy].map((folder) => path.join(folder, ignored));
    if (statOf(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const stat = statOf(from);
    if (replacedFiles.some((file) => file.startsWith(`${ignored}/`))) {
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    } else if (stat?.isDirectory() && path.basename(ignored) === PACKAGES_FOLDER) {
      linkInstalledPackages(from, to);
    } else if (stat?.isFile()) {
      fs.symlinkSync(from, to);
    } else {
      copyEntry(place, ignored);
    }
  }
}

function copyRepository(place, replacedFiles, isWhole) {
  copyGitState(place);
  const checked = [TRACKED, UNTRACKED].flatMap((options) => listFiles(place.topFolder, options));
  copyFiles(place, isWhole ? checked : checked.filter((name) => IGNORE_FILE.test(name)));
  if (isWhole) linkIgnoredFiles(place, replacedFiles);
}

export function namePathsOf(rootDir, copyDir, run) {
  try {
    return run();
  } catch (error) {
    if (!error.message.includes(copyDir)) throw error;
    throw new Error(error.message.replaceAll(copyDir, rootDir), { cause: error });
  }
}

export function withWorkingCopy(rootDir, replacedFiles, run, { isWhole = true } = {}) {
  return withTemporaryFolder("copy", (tmpDir) => {
    const prefix = repoPrefix(rootDir);
    const realRoot = fs.realpathSync(rootDir);
    const topFolder = path.resolve(realRoot, path.posix.relative(prefix ?? "", "") || ".");
    const copy = path.join(tmpDir, "tree");
    const place = { topFolder, copy };
    if (prefix === null) {
      copyFiles(place, listRepoFiles(topFolder));
    } else {
      const replaced = replacedFiles.map((file) => path.posix.join(prefix, file));
      copyRepository(place, replaced, isWhole);
    }
    const copiedRoot = path.resolve(copy, prefix ?? "");
    fs.mkdirSync(copiedRoot, { recursive: true });
    return namePathsOf(rootDir, copiedRoot, () => run(copiedRoot, copy));
  });
}
