import {
  listChanges,
  repoPrefix,
  resolveDiffBaseRef,
  resolveGitBaseRef,
} from "../check-static-analysis/tools/git-snapshots.mjs";

const AUTOMATION_FILES = ["automation.json", ".github/automation.json"];

export const isSettingsFile = (name) => name.startsWith(".markdownlint") || name === ".gitignore";

const everyFile = (reason) => ({
  description: `checks every file, because ${reason}`,
});

export function chooseScanScope({ cwd, baseRef, configPath }) {
  if (repoPrefix(cwd) !== "") return everyFile("this folder is not the root of a git repository");
  const resolvedBaseRef = resolveGitBaseRef(cwd, baseRef);
  if (resolvedBaseRef === "")
    return everyFile(`the base branch ${baseRef} is not in this checkout`);
  let changes;
  try {
    changes = listChanges(cwd, resolveDiffBaseRef(cwd, resolvedBaseRef));
  } catch (error) {
    return everyFile(`the changed files could not be listed: ${error.message}`);
  }
  const changedFiles = new Set([...changes.changedAll, ...changes.renames.keys()]);
  const settings = [...changedFiles].find(
    (file) =>
      isSettingsFile(file.split("/").at(-1)) || [...AUTOMATION_FILES, configPath].includes(file),
  );
  if (settings !== undefined) return everyFile(`this change edits ${settings}`);
  return {
    changedFiles,
    description:
      "checks only the files that this change adds or edits. A run without a base branch, such as a scheduled one, checks every file",
  };
}
