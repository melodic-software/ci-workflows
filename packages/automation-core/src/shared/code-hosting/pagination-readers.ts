import type {
  PullCommitIR,
  PullFileIR,
  ReviewThreadIR,
} from "#shared/kernel/index.ts";
import {
  type GraphqlConnectionPage,
  type PaginatedResult,
  type PaginationOptions,
  paginateGraphqlConnection,
} from "#shared/runtime/index.ts";

/** Paginate pull request changed files cleanly without `first: 100` silent truncation. */
export async function paginatePullFiles(
  fetchPage: (
    after: string | null,
    pageIndex: number,
  ) => Promise<GraphqlConnectionPage<PullFileIR>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<PullFileIR>> {
  return paginateGraphqlConnection(fetchPage, options);
}

/** Paginate pull request commits cleanly without silent truncation. */
export async function paginatePullCommits(
  fetchPage: (
    after: string | null,
    pageIndex: number,
  ) => Promise<GraphqlConnectionPage<PullCommitIR>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<PullCommitIR>> {
  return paginateGraphqlConnection(fetchPage, options);
}

/** Paginate pull request review threads cleanly without silent truncation. */
export async function paginatePullReviewThreads(
  fetchPage: (
    after: string | null,
    pageIndex: number,
  ) => Promise<GraphqlConnectionPage<ReviewThreadIR>>,
  options: PaginationOptions = {},
): Promise<PaginatedResult<ReviewThreadIR>> {
  return paginateGraphqlConnection(fetchPage, options);
}
