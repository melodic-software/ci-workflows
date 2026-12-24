import { spawnSync } from "node:child_process";
import process from "node:process";

import { buildGitEnv } from "./git-auth-env.mjs";

export const SHA_PATTERN = /^[0-9a-f]{40}$/u;

const REGULAR_FILE = /^100644 blob ([0-9a-f]{40})\t/u;

const stdoutText = (run) => (run.status === 0 ? run.stdout.toString().trim() : "");

export function createGitRunner(env) {
  const gitEnv = buildGitEnv(env);
  return (...args) =>
    spawnSync("git", args, {
      cwd: env.GITHUB_WORKSPACE || process.cwd(),
      env: gitEnv,
    });
}

/** The commit at the tip of the default branch, or an empty string when Git cannot tell. */
export function resolveDefaultBranchTip(git, branch, prefetched) {
  if (!branch || branch.startsWith("-")) return "";
  if (git("check-ref-format", `refs/heads/${branch}`).status !== 0) return "";
  const tracking = `refs/remotes/origin/${branch}`;
  const readTip = () => {
    const tip = stdoutText(git("rev-parse", "--verify", `${tracking}^{commit}`));
    return SHA_PATTERN.test(tip) ? tip : "";
  };
  const fetchedBefore = prefetched ? readTip() : "";
  if (fetchedBefore) return fetchedBefore;
  const fetched = git(
    "fetch",
    "--quiet",
    "--no-tags",
    "--depth=1",
    "--filter=blob:none",
    "origin",
    `+refs/heads/${branch}:${tracking}`,
  );
  if (fetched.status !== 0) {
    process.stderr.write(`Could not fetch ${branch}.\n`);
    return "";
  }
  return readTip();
}

function findBrokenFolder(git, commit, filePath) {
  const names = filePath.split("/").slice(0, -1);
  return names
    .map((_, index) => names.slice(0, index + 1).join("/"))
    .find((folder) => {
      const listed = git("ls-tree", commit, "--", folder);
      return listed.status !== 0 || !/^(?:040000 tree |$)/u.test(listed.stdout.toString());
    });
}

/**
 * Read one file of a commit: `{ sha, buffer }` for a regular (100644) file, `{}` when
 * the commit does not have it, and `{ problem }` for anything else.
 */
export function readBranchFile(git, commit, filePath) {
  const listed = git("ls-tree", commit, "--", filePath);
  if (listed.status !== 0) return { problem: "Git cannot list it" };
  const entry = listed.stdout.toString();
  if (entry === "") {
    const folder = findBrokenFolder(git, commit, filePath);
    return folder
      ? { problem: `its folder ${folder} is not a plain folder, or Git cannot list it` }
      : {};
  }
  const sha = REGULAR_FILE.exec(entry)?.[1];
  if (!sha) return { problem: "it is not a regular file with mode 100644" };
  const blob = git("cat-file", "blob", sha);
  return blob.status === 0 ? { sha, buffer: blob.stdout } : { problem: "Git cannot read it" };
}
