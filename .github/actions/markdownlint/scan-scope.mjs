import fs from "node:fs";
import path from "node:path";

import {
  baseFile,
  listChanges,
  listRepoFiles,
  repoPrefix,
  resolveDiffBaseRef,
  resolveGitBaseRef,
} from "../check-static-analysis/tools/git-snapshots.mjs";

const AUTOMATION_FILES = ["automation.json", ".github/automation.json"];
const NAMES_ANOTHER_FILE = /\b(?:extends|customRules|markdownItPlugins)\b/u;

const isConfigName = (name) => name.startsWith(".markdownlint");

export const isSettingsFile = (name) => isConfigName(name) || name === ".gitignore";

const everyFile = (reason) => ({
  description: `checks every file, because ${reason}`,
});

function hasSettings(packageJson) {
  if (packageJson === null) return false;
  try {
    return Object.hasOwn(JSON.parse(String(packageJson)), "markdownlint-cli2");
  } catch {
    return true;
  }
}

function openSettings({ cwd, configPath, diffBaseRef }) {
  const configInput = path.relative(cwd, path.resolve(cwd, configPath));
  const inCheckout = (file) => path.join(cwd, file);
  const readHead = (file) =>
    fs.existsSync(inCheckout(file)) ? fs.readFileSync(inCheckout(file), "utf8") : null;
  const isPackage = (file) => path.basename(file) === "package.json";
  const isConfig = (file) => isConfigName(path.basename(file)) || file === configInput;
  return {
    isSettings: (file) =>
      isConfig(file) ||
      isSettingsFile(path.basename(file)) ||
      AUTOMATION_FILES.includes(file) ||
      (isPackage(file) &&
        [readHead(file), baseFile(cwd, diffBaseRef, file)].some((content) => hasSettings(content))),
    readsAnotherFile: (file) =>
      (isConfig(file) || (isPackage(file) && hasSettings(readHead(file)))) &&
      (fs.lstatSync(inCheckout(file)).isSymbolicLink() || NAMES_ANOTHER_FILE.test(readHead(file))),
  };
}

export function chooseScanScope({ cwd, baseRef, configPath }) {
  if (repoPrefix(cwd) !== "") return everyFile("this folder is not the root of a git repository");
  const resolvedBaseRef = resolveGitBaseRef(cwd, baseRef);
  if (resolvedBaseRef === "")
    return everyFile(`the base branch ${baseRef} is not in this checkout`);
  const diffBaseRef = resolveDiffBaseRef(cwd, resolvedBaseRef);
  let changes;
  try {
    changes = listChanges(cwd, diffBaseRef);
  } catch (error) {
    return everyFile(`the changed files could not be listed: ${error.message}`);
  }
  const changedFiles = new Set([...changes.changedAll, ...changes.renames.keys()]);
  const { isSettings, readsAnotherFile } = openSettings({ cwd, configPath, diffBaseRef });
  const settings = [...changedFiles].find(isSettings);
  if (settings !== undefined) return everyFile(`this change edits ${settings}`);
  const repoFiles = listRepoFiles(cwd);
  if (repoFiles.some((file) => file.includes("\\")))
    return everyFile("a file name with a backslash cannot be found in the list of changed files");
  const pointer = repoFiles.find(readsAnotherFile);
  if (pointer !== undefined)
    return everyFile(`${pointer} reads another file, which this change may edit`);
  return {
    changedFiles,
    description:
      "checks only the files that this change adds or edits. A run without a base branch, such as a scheduled one, checks every file",
  };
}
