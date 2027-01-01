import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isRealFolder, linkInstalledPackages } from "./dependency-links.mjs";
import { gitOutput, repoPrefix } from "./git-files.mjs";
import { deferTerminationSignals } from "./termination-signals.mjs";

const PACKAGES_FOLDER = "node_modules";
const EXCLUDED = ["--exclude-standard", `--exclude=${PACKAGES_FOLDER}`];
const IGNORED = ["--others", "--ignored", "--directory", ...EXCLUDED];
const CHECKED = ["--cached", "--others", ...EXCLUDED];
const MAX_BYTES_IN_MEMORY = 8 * 1024 * 1024;
const IGNORE_FILE = /(?:^|\/)\.(?:git)?ignore$/u;
const GIT_STATE = /^(?:HEAD|index|sharedindex\..+)$/u;

const statOf = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

function listFiles(topFolder, options) {
  const names = gitOutput(topFolder, ["ls-files", "-z", ...options]).split("\0");
  return [...new Set(names.filter(Boolean).map((name) => name.replace(/\/$/u, "")))];
}

function copyGitState(topFolder, copy) {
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

function copyEntry(from, to) {
  const stat = statOf(from);
  if (stat?.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
  else if (stat?.isDirectory()) fs.symlinkSync(from, to, "junction");
  else if (stat?.isFile()) copyFile(from, to, stat);
}

function copyFiles(topFolder, copy, names) {
  for (const [folder, files] of Map.groupBy(names, path.posix.dirname)) {
    if (!isRealFolder(topFolder, folder)) continue;
    fs.mkdirSync(path.join(copy, folder), { recursive: true });
    for (const file of files) copyEntry(path.join(topFolder, file), path.join(copy, file));
  }
}

function linkIgnoredFiles(topFolder, copy, replacedFiles) {
  for (const ignored of listFiles(topFolder, IGNORED)) {
    const [from, to] = [topFolder, copy].map((folder) => path.join(folder, ignored));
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
      copyEntry(from, to);
    }
  }
}

export function withWorkingCopy(rootDir, replacedFiles, run, { isWhole = true } = {}) {
  deferTerminationSignals();
  const prefix = repoPrefix(rootDir) ?? "";
  const topFolder = path.resolve(fs.realpathSync(rootDir), path.posix.relative(prefix, "") || ".");
  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sa-copy-"));
  const copy = path.join(tmpDir, "tree");
  try {
    copyGitState(topFolder, copy);
    const checked = listFiles(topFolder, CHECKED);
    copyFiles(
      topFolder,
      copy,
      isWhole ? checked : checked.filter((name) => IGNORE_FILE.test(name)),
    );
    if (isWhole) {
      const replaced = replacedFiles.map((file) => path.posix.join(prefix, file));
      linkIgnoredFiles(topFolder, copy, replaced);
    }
    const copiedRoot = path.join(copy, prefix);
    fs.mkdirSync(copiedRoot, { recursive: true });
    return run(copiedRoot);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
