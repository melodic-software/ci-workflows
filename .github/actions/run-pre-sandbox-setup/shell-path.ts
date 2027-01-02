import fs from "node:fs";
import path from "node:path";

const DIRECTORY_PATTERN = /^\/[\w@%+=,./-]+$/u;

function readToolDirectory(entry: string, setupHome: string): string {
  const isDirectory =
    DIRECTORY_PATTERN.test(entry) &&
    fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory() === true;
  const directory = isDirectory ? fs.realpathSync(entry) : "";
  if (
    !DIRECTORY_PATTERN.test(directory) ||
    !directory.startsWith(`${fs.realpathSync(setupHome)}${path.sep}`)
  ) {
    throw new Error(
      `setup.preSandboxCommand added ${JSON.stringify(entry)} to GITHUB_PATH, but the agent's shell takes only folders in the HOME of the setup, which the agent cannot change. Fix: install the tools in $HOME`,
    );
  }
  return directory;
}

/** Joins the folders that the setup wrote to GITHUB_PATH; the last one comes first, as in GitHub Actions. */
export function readShellPath(pathFile: string, setupHome: string): string {
  return fs
    .readFileSync(pathFile, "utf8")
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((entry) => readToolDirectory(entry, setupHome))
    .reverse()
    .join(":");
}
