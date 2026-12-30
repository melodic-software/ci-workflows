// @ts-check
import process from "node:process";

import { readAll } from "./eligibility.mjs";

/** @import { Reader, SyncRequest } from "./types.ts" */
/** @import { ChangedFile } from "../automerge-dependabot/types.ts" */

/** The merge gate exempts these statuses only, so a sync with any other one needs a review. */
export const UNREVIEWED_SYNC_STATUSES = ["added", "modified"];

const EXEMPTIONS_PATH = ".github/standards-sync-review-exempt.json";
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
async function listChangedFiles({ request, repository, pullRequest, files }) {
  /** @type {ChangedFile[]} */
  const listed =
    files ?? (await readAll(request, `/repos/${repository}/pulls/${pullRequest.number}/files`));
  if (listed.length < pullRequest.changed_files) {
    throw new Error(`GitHub listed ${listed.length} of ${pullRequest.changed_files} files`);
  }
  return listed;
}

/** @param {SyncRequest} params */
export async function standardsSyncNeedsReview(params) {
  const { request, repository, pullRequest } = params;
  const baseSha = String(pullRequest.base?.sha ?? "");
  if (!SHA_RE.test(baseSha)) return false;
  /** @type {ChangedFile[]} */
  let files = [];
  try {
    files = await listChangedFiles(params);
  } catch (error) {
    process.stdout.write(
      `The changed files of pull request #${pullRequest.number} could not all be listed (${errorFacts(error).message}), so it is reviewed.\n`,
    );
    return true;
  }
  const other = files.find(({ status }) => !UNREVIEWED_SYNC_STATUSES.includes(status));
  if (other) {
    process.stdout.write(
      `Review of this standards sync pull request: ${JSON.stringify(other.filename)} is ${other.status}, and only a sync that adds or modifies files can go without a review.\n`,
    );
    return true;
  }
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
      `::warning file=${EXEMPTIONS_PATH}::This file must be a JSON object whose exemptPathsPattern is a non-empty string that JavaScript accepts as new RegExp(pattern, "u"), which rejects an unneeded escape such as \\-. Correct it on the base branch. Do not delete the file: then a standards sync pull request that only adds or modifies files is not reviewed. Until it is correct, every one is.\n`,
    );
    return true;
  }
  return !files.every(({ filename }) => exemptPaths.test(filename));
}
