import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const BRANCH_REF_PREFIX = "refs/heads/";

/**
 * Normalize a `pull_request` base branch name or a `merge_group` base ref
 * (`refs/heads/<branch>`) to the branch name; empty stays empty.
 * @param {string | undefined} raw
 * @returns {string}
 */
export function normalizeBaseBranch(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (/[\r\n]/u.test(value)) {
    throw new Error("policy-ratchets: base ref contains a line break.");
  }
  if (value.startsWith(BRANCH_REF_PREFIX)) {
    return value.slice(BRANCH_REF_PREFIX.length);
  }
  if (value.startsWith("refs/")) {
    throw new Error(
      `policy-ratchets: base ref ${value} is not a branch; pass a branch name or refs/heads/<branch>.`,
    );
  }
  return value;
}

export function qualifyBaseRef(branch) {
  return branch ? `refs/remotes/origin/${branch}` : "";
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const branch = normalizeBaseBranch(process.env.BASE_REF);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `branch=${branch}\n`, "utf8");
  }
}
