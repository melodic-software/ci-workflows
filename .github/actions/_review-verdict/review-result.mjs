// @ts-check
import process from "node:process";
import { pathToFileURL } from "node:url";

import { readReviewResult } from "#automation-core/code-hosting";

import { ghRest } from "./merge-queue.mjs";

/** @import { CommitReview, CommitReviewRequest } from "./types.ts" */
/** @import { ReviewStatusRecord } from "#automation-core/code-hosting" */

const PAGE_SIZE = 100;
const UNREADABLE = new Set([403, 404]);

/** @param {string} repository @param {string} sha */
const statusesRoute = (repository, sha) => `/repos/${repository}/commits/${sha}/statuses`;

/** @param {unknown} error */
const statusOf = (error) =>
  typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 0;

/** @param {CommitReviewRequest} params @returns {Promise<CommitReview>} */
export async function readCommitReview({ get, repository, sha }) {
  /** @type {ReviewStatusRecord[]} */
  const statuses = [];
  /** @type {ReviewStatusRecord[]} */
  let page = [];
  try {
    do {
      const number = statuses.length / PAGE_SIZE + 1;
      page = await get(`${statusesRoute(repository, sha)}?per_page=${PAGE_SIZE}&page=${number}`);
      statuses.push(...page);
    } while (page.length === PAGE_SIZE);
  } catch (error) {
    if (!UNREADABLE.has(statusOf(error))) throw error;
    process.stdout.write(
      `::warning::The review result of ${sha} could not be read: ${repository} refused to list its commit statuses. Fix: grant \`statuses: read\` to this job.\n`,
    );
    return { isReadable: false, result: undefined };
  }
  return { isReadable: true, result: readReviewResult(statuses) };
}

/** @param {{ request: (route: string) => Promise<{ data: unknown }> }} github @returns {CommitReviewRequest["get"]} */
export const octokitGet = (github) => async (route) => {
  const { data } = await github.request(`GET ${route}`);
  return /** @type {ReviewStatusRecord[]} */ (data);
};

/** @param {readonly (string | undefined)[]} args */
function printCommitReview([repository = "", sha = ""]) {
  const pages = /** @type {unknown} */ (
    ghRest(statusesRoute(repository, sha).slice(1), { paginate: true })
  );
  const statuses = /** @type {ReviewStatusRecord[][]} */ (pages).flat();
  process.stdout.write(`${JSON.stringify(readReviewResult(statuses) ?? null)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  printCommitReview(process.argv.slice(2));
}
