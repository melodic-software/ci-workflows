/**
 * Fail-closed pagination helpers for GitHub pull-request files (3,000-file REST cap)
 * and commits (>250-commit cursor pagination fallback).
 */

import { BoundaryParseError } from "./github-reader.mjs";

/** @typedef {import("../policy-types.js").PaginatedPullCommits} PaginatedPullCommits */
/** @typedef {import("../policy-types.js").PaginatedPullFiles} PaginatedPullFiles */
/** @typedef {import("../policy-types.js").PullCommitIR} PullCommitIR */
/** @typedef {import("../policy-types.js").PullCommitsCursorResult} PullCommitsCursorResult */
/** @typedef {import("../policy-types.js").PullCommitsPageResult} PullCommitsPageResult */
/** @typedef {import("../policy-types.js").PullFileIR} PullFileIR */
/** @typedef {import("../policy-types.js").PullFilesPageResult} PullFilesPageResult */

export const GITHUB_PR_FILES_CAP = 3000;
export const GITHUB_PR_COMMITS_REST_CAP = 250;
const DEFAULT_PER_PAGE = 100;
const MAX_CURSOR_PAGES = 100;

/**
 * Extract the `rel="next"` URL from an RFC 8288 HTTP Link header.
 * @param {string | null | undefined} linkHeader
 * @returns {string | null}
 */
export function parseNextLink(linkHeader) {
  if (typeof linkHeader !== "string" || linkHeader.trim() === "") {
    return null;
  }
  for (const part of linkHeader.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/iu.exec(part);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

/**
 * Normalize one raw pull-request file entry into a frozen `PullFileIR`.
 * @param {unknown} raw
 * @returns {PullFileIR}
 */
function normalizePullFile(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BoundaryParseError("PR file entry must be an object");
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (typeof obj.filename !== "string" || obj.filename.trim() === "") {
    throw new BoundaryParseError("PR file entry missing filename");
  }
  const additions =
    typeof obj.additions === "number" && Number.isFinite(obj.additions)
      ? Math.max(0, Math.trunc(obj.additions))
      : 0;
  const deletions =
    typeof obj.deletions === "number" && Number.isFinite(obj.deletions)
      ? Math.max(0, Math.trunc(obj.deletions))
      : 0;
  const changes =
    typeof obj.changes === "number" && Number.isFinite(obj.changes)
      ? Math.max(0, Math.trunc(obj.changes))
      : additions + deletions;
  const status = typeof obj.status === "string" ? obj.status : "modified";
  return Object.freeze(
    typeof obj.sha === "string" && obj.sha !== ""
      ? {
          filename: obj.filename,
          status,
          additions,
          deletions,
          changes,
          sha: obj.sha,
        }
      : { filename: obj.filename, status, additions, deletions, changes },
  );
}

/**
 * Normalize one raw pull-request commit entry into a frozen `PullCommitIR`.
 * @param {unknown} raw
 * @returns {PullCommitIR}
 */
function normalizePullCommit(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BoundaryParseError("PR commit entry must be an object");
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const sha =
    typeof obj.sha === "string"
      ? obj.sha
      : typeof obj.oid === "string"
        ? obj.oid
        : "";
  if (!/^[0-9a-f]{40}$/u.test(sha)) {
    throw new BoundaryParseError(
      `PR commit entry missing valid 40-hex sha: ${String(sha)}`,
    );
  }
  const nestedCommit =
    obj.commit && typeof obj.commit === "object"
      ? /** @type {Record<string, unknown>} */ (obj.commit)
      : null;
  const message =
    typeof obj.message === "string"
      ? obj.message
      : typeof nestedCommit?.message === "string"
        ? nestedCommit.message
        : "";
  const nestedAuthor =
    obj.author && typeof obj.author === "object"
      ? /** @type {Record<string, unknown>} */ (obj.author)
      : null;
  const authorLogin =
    typeof obj.authorLogin === "string"
      ? obj.authorLogin
      : typeof nestedAuthor?.login === "string"
        ? nestedAuthor.login
        : undefined;
  return Object.freeze(
    authorLogin !== undefined
      ? { sha, message, authorLogin }
      : { sha, message },
  );
}

/**
 * Paginate `pulls/{n}/files` up to GitHub's 3,000-file REST cap and surface
 * truncation fail-closed whenever the cap is reached or expected total exceeds it.
 * @param {{
 *   readonly fetchPage: (params: { readonly page: number; readonly perPage: number; readonly nextUrl: string | null }) => Promise<PullFilesPageResult>;
 *   readonly perPage?: number;
 *   readonly maxFiles?: number;
 *   readonly expectedTotalFiles?: number;
 * }} options
 * @returns {Promise<PaginatedPullFiles>}
 */
export async function paginatePullFiles({
  fetchPage,
  perPage = DEFAULT_PER_PAGE,
  maxFiles = GITHUB_PR_FILES_CAP,
  expectedTotalFiles,
}) {
  const safePerPage = Math.max(
    1,
    Math.min(DEFAULT_PER_PAGE, Math.trunc(perPage)),
  );
  const safeCap = Math.max(
    1,
    Math.min(GITHUB_PR_FILES_CAP, Math.trunc(maxFiles)),
  );
  const maxPages = Math.ceil(safeCap / safePerPage);
  /** @type {PullFileIR[]} */
  const files = [];
  let page = 1;
  /** @type {string | null} */
  let nextUrl = null;
  let pagesFetched = 0;
  let hasMoreAfterCap = false;

  while (page <= maxPages && files.length < safeCap) {
    const response = await fetchPage({ page, perPage: safePerPage, nextUrl });
    pagesFetched += 1;
    if (!Array.isArray(response.items)) {
      throw new BoundaryParseError("fetchPage must return an items array");
    }
    for (const entry of response.items) {
      if (files.length >= safeCap) {
        hasMoreAfterCap = true;
        break;
      }
      files.push(normalizePullFile(entry));
    }
    nextUrl = response.nextUrl ?? null;
    const pageExhausted =
      response.items.length === 0 ||
      (response.nextUrl === undefined && response.items.length < safePerPage) ||
      response.nextUrl === null;
    if (pageExhausted) {
      break;
    }
    if (files.length >= safeCap || page >= maxPages) {
      hasMoreAfterCap = true;
      break;
    }
    page += 1;
  }

  const exceedsExpected =
    typeof expectedTotalFiles === "number" && expectedTotalFiles > files.length;
  const capReached =
    files.length >= safeCap && (hasMoreAfterCap || exceedsExpected);
  const truncated = capReached || exceedsExpected;

  return Object.freeze({
    files: Object.freeze(files),
    pagesFetched,
    totalCount: files.length,
    capReached,
    truncated,
  });
}

/**
 * Paginate `pulls/{n}/commits`, automatically switching to cursor-based pagination
 * when a pull request exceeds GitHub's 250-commit REST cap.
 * @param {{
 *   readonly fetchPage?: (params: { readonly page: number; readonly perPage: number; readonly nextUrl: string | null }) => Promise<PullCommitsPageResult>;
 *   readonly fetchCursorPage?: (afterCursor: string | null) => Promise<PullCommitsCursorResult>;
 *   readonly perPage?: number;
 *   readonly restCap?: number;
 *   readonly expectedTotalCommits?: number;
 * }} options
 * @returns {Promise<PaginatedPullCommits>}
 */
export async function paginatePullCommits({
  fetchPage,
  fetchCursorPage,
  perPage = DEFAULT_PER_PAGE,
  restCap = GITHUB_PR_COMMITS_REST_CAP,
  expectedTotalCommits,
}) {
  const safePerPage = Math.max(
    1,
    Math.min(DEFAULT_PER_PAGE, Math.trunc(perPage)),
  );
  const safeRestCap = Math.max(
    1,
    Math.min(GITHUB_PR_COMMITS_REST_CAP, Math.trunc(restCap)),
  );

  const shouldUseCursorFirst =
    typeof fetchCursorPage === "function" &&
    (typeof fetchPage !== "function" ||
      (typeof expectedTotalCommits === "number" &&
        expectedTotalCommits > safeRestCap));

  if (shouldUseCursorFirst && fetchCursorPage) {
    return collectViaCursor(fetchCursorPage);
  }
  if (typeof fetchPage !== "function") {
    throw new BoundaryParseError(
      "paginatePullCommits requires fetchPage or fetchCursorPage",
    );
  }

  /** @type {PullCommitIR[]} */
  const commits = [];
  let page = 1;
  /** @type {string | null} */
  let nextUrl = null;
  let pagesFetched = 0;
  let hitRestCapWithMore = false;
  const maxRestPages = Math.ceil(safeRestCap / safePerPage);

  while (page <= maxRestPages && commits.length < safeRestCap) {
    const response = await fetchPage({ page, perPage: safePerPage, nextUrl });
    pagesFetched += 1;
    if (!Array.isArray(response.items)) {
      throw new BoundaryParseError("fetchPage must return an items array");
    }
    for (const entry of response.items) {
      if (commits.length >= safeRestCap) {
        hitRestCapWithMore = true;
        break;
      }
      commits.push(normalizePullCommit(entry));
    }
    nextUrl = response.nextUrl ?? null;
    const exhausted =
      response.items.length === 0 ||
      (response.nextUrl === undefined && response.items.length < safePerPage) ||
      response.nextUrl === null;
    if (exhausted) {
      break;
    }
    if (commits.length >= safeRestCap || page >= maxRestPages) {
      hitRestCapWithMore = true;
      break;
    }
    page += 1;
  }

  const exceedsExpected =
    typeof expectedTotalCommits === "number" &&
    expectedTotalCommits > commits.length;
  if (
    (hitRestCapWithMore || exceedsExpected) &&
    typeof fetchCursorPage === "function"
  ) {
    return collectViaCursor(fetchCursorPage);
  }

  return Object.freeze({
    commits: Object.freeze(commits),
    pagesFetched,
    totalCount: commits.length,
    usedCursorPagination: false,
    truncated: hitRestCapWithMore || exceedsExpected,
  });
}

/**
 * @param {(afterCursor: string | null) => Promise<PullCommitsCursorResult>} fetchCursorPage
 * @returns {Promise<PaginatedPullCommits>}
 */
async function collectViaCursor(fetchCursorPage) {
  /** @type {PullCommitIR[]} */
  const commits = [];
  /** @type {string | null} */
  let cursor = null;
  let pagesFetched = 0;
  let truncated = false;

  for (let i = 0; i < MAX_CURSOR_PAGES; i += 1) {
    const page = await fetchCursorPage(cursor);
    pagesFetched += 1;
    if (!Array.isArray(page.items)) {
      throw new BoundaryParseError(
        "fetchCursorPage must return an items array",
      );
    }
    for (const entry of page.items) {
      commits.push(normalizePullCommit(entry));
    }
    if (!page.hasNextPage) {
      break;
    }
    if (typeof page.endCursor !== "string" || page.endCursor === "") {
      truncated = true;
      break;
    }
    cursor = page.endCursor;
    if (i === MAX_CURSOR_PAGES - 1) {
      truncated = true;
    }
  }

  return Object.freeze({
    commits: Object.freeze(commits),
    pagesFetched,
    totalCount: commits.length,
    usedCursorPagination: true,
    truncated,
  });
}
