// @ts-check
import process from "node:process";

/** @import { Reader, SyncRequest } from "./types.ts" */
/** @import { ChangedFile } from "../automerge-dependabot/types.ts" */

const EXEMPTIONS_PATH = ".github/standards-sync-review-exempt.json";
const FILES_PER_PAGE = 100;
const SHA_RE = /^[0-9a-f]{40}$/u;

/** @param {Reader & { baseSha: string }} params */
async function readExemptions({ request, repository, baseSha }) {
  const response = await request(
    `/repos/${repository}/contents/${EXEMPTIONS_PATH}?ref=${baseSha}`,
    "application/vnd.github.raw+json",
  );
  return response.text();
}

/** @param {unknown} error @returns {{ status?: number, message?: string }} */
const errorFacts = (error) => (typeof error === "object" && error !== null ? error : {});

/** @param {string} text */
function parseExemptPaths(text) {
  try {
    /** @type {{ exemptPathsPattern?: unknown } | null} */
    const doc = JSON.parse(text);
    const pattern = doc?.exemptPathsPattern;
    if (typeof pattern !== "string" || pattern === "") return null;
    RegExp(pattern, "u");
    return new RegExp(`^(?:${pattern})$`, "u");
  } catch {
    return null;
  }
}

/** @param {SyncRequest} params */
async function listChangedPaths({ request, repository, pullRequest }) {
  /** @type {ChangedFile[]} */
  const files = [];
  /** @type {ChangedFile[]} */
  let page = [];
  do {
    const pageNumber = files.length / FILES_PER_PAGE + 1;
    const response = await request(
      `/repos/${repository}/pulls/${pullRequest.number}/files?per_page=${FILES_PER_PAGE}&page=${pageNumber}`,
    );
    page = await response.json();
    files.push(...page);
  } while (page.length === FILES_PER_PAGE);
  if (files.length < pullRequest.changed_files) {
    throw new Error(`GitHub listed ${files.length} of ${pullRequest.changed_files} files`);
  }
  return files.flatMap((file) =>
    [file.filename, file.previous_filename].filter(
      /** @returns {name is string} */ (name) => Boolean(name),
    ),
  );
}

/** @param {SyncRequest} params */
export async function standardsSyncNeedsReview({ request, repository, pullRequest }) {
  const baseSha = String(pullRequest.base?.sha ?? "");
  if (!SHA_RE.test(baseSha)) return false;
  let text = "";
  try {
    text = await readExemptions({ request, repository, baseSha });
  } catch (error) {
    const { status, message } = errorFacts(error);
    const isMissing = status === 404;
    process.stdout.write(
      `${isMissing ? "No review" : "Review"} of this standards sync pull request: ${EXEMPTIONS_PATH} at ${baseSha} was not read (${message}).\n`,
    );
    return !isMissing;
  }

  const exemptPaths = parseExemptPaths(text);
  if (!exemptPaths) {
    process.stdout.write(
      `::warning file=${EXEMPTIONS_PATH}::This file must be a JSON object whose exemptPathsPattern is a non-empty string that JavaScript accepts as new RegExp(pattern, "u"), which rejects an unneeded escape such as \\-. Correct it on the base branch. Do not delete the file: then no standards sync pull request is reviewed. Until it is correct, every one is.\n`,
    );
    return true;
  }
  try {
    const paths = await listChangedPaths({ request, repository, pullRequest });
    return !paths.every((changedPath) => exemptPaths.test(changedPath));
  } catch (error) {
    process.stdout.write(
      `The changed files of pull request #${pullRequest.number} could not all be listed (${errorFacts(error).message}), so it is reviewed.\n`,
    );
    return true;
  }
}
