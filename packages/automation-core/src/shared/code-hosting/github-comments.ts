import { isTrustedAutomationBotComment } from "./github-bots.ts";

export interface GitHubRepoRef {
  readonly owner: string;
  readonly repo: string;
}

export interface GitHubCommentRecord {
  readonly id?: number | string | null;
  readonly body?: string | null;
  readonly user?: { readonly login?: string; readonly type?: string } | null;
  readonly author?: {
    readonly login?: string;
    readonly __typename?: string;
  } | null;
}

export interface GitHubIssuesApi {
  readonly listComments: (params: {
    readonly owner: string;
    readonly repo: string;
    readonly issue_number: number;
    readonly per_page?: number;
    readonly page?: number;
  }) => Promise<{ readonly data?: readonly GitHubCommentRecord[] }>;
  readonly updateComment: (params: {
    readonly owner: string;
    readonly repo: string;
    readonly comment_id: number;
    readonly body: string;
  }) => Promise<unknown>;
  readonly createComment: (params: {
    readonly owner: string;
    readonly repo: string;
    readonly issue_number: number;
    readonly body: string;
  }) => Promise<{ readonly data?: { readonly id?: number } } | undefined>;
}

export interface GitHubPullsApi {
  readonly list: (params: {
    readonly owner: string;
    readonly repo: string;
    readonly head: string;
    readonly state: "open";
    readonly per_page?: number;
  }) => Promise<{ readonly data: readonly { readonly number: number }[] }>;
  readonly create: (params: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly head: string;
    readonly base: string;
    readonly body: string;
  }) => Promise<{ readonly data: { readonly number: number } }>;
}

export type GitHubPaginateFn = (
  endpoint: unknown,
  params: Readonly<Record<string, unknown>>,
) => Promise<readonly unknown[]>;

export interface GitHubApiClient {
  readonly paginate?: GitHubPaginateFn;
  readonly rest: {
    readonly issues: GitHubIssuesApi;
    readonly pulls?: GitHubPullsApi;
  };
}

export interface ListIssueCommentsParams {
  readonly github: GitHubApiClient;
  readonly repo: GitHubRepoRef;
  readonly issueNumber: number;
  readonly maxPages?: number;
}

export interface FindLatestStickyCommentParams {
  readonly comments: readonly GitHubCommentRecord[];
  readonly markers: readonly string[];
  readonly requireBotType?: boolean;
  readonly extraBaseLogins?: readonly string[];
}

export interface UpsertIssueCommentParams {
  readonly github: GitHubApiClient;
  readonly repo: GitHubRepoRef;
  readonly issueNumber: number;
  readonly body: string;
  readonly existingCommentId?: number | null;
  readonly tolerateNotFound?: boolean;
  readonly tolerateForbidden?: boolean;
}

export interface UpsertStickyCommentParams {
  readonly github: GitHubApiClient;
  readonly repo: GitHubRepoRef;
  readonly issueNumber: number;
  readonly body: string;
  readonly markers: readonly string[];
  readonly comments?: readonly GitHubCommentRecord[];
  readonly requireBotType?: boolean;
  readonly extraBaseLogins?: readonly string[];
  readonly tolerateNotFound?: boolean;
  readonly tolerateForbidden?: boolean;
  readonly maxPages?: number;
}

export interface UpsertCommentResult {
  readonly id: number | null;
  readonly action: "updated" | "created";
}

export interface EnsureOpenPullRequestParams {
  readonly github: GitHubApiClient;
  readonly repo: GitHubRepoRef;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly retry?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const DEFAULT_MAX_COMMENT_PAGES = 10;
const COMMENTS_PER_PAGE = 100;

function isHttpStatus(error: unknown, code: number): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    readonly status?: number;
    readonly response?: { readonly status?: number };
  };
  return candidate.status === code || candidate.response?.status === code;
}

export async function listIssueComments(
  params: ListIssueCommentsParams,
): Promise<readonly GitHubCommentRecord[]> {
  const { github, repo, issueNumber } = params;
  if (typeof github.paginate === "function") {
    const paged = await github.paginate(github.rest.issues.listComments, {
      ...repo,
      issue_number: issueNumber,
      per_page: COMMENTS_PER_PAGE,
    });
    return Array.isArray(paged)
      ? (paged as readonly GitHubCommentRecord[])
      : [];
  }
  const maxPages = params.maxPages ?? DEFAULT_MAX_COMMENT_PAGES;
  const collected: GitHubCommentRecord[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await github.rest.issues.listComments({
      ...repo,
      issue_number: issueNumber,
      per_page: COMMENTS_PER_PAGE,
      page,
    });
    const batch = Array.isArray(res?.data) ? res.data : [];
    collected.push(...batch);
    if (batch.length < COMMENTS_PER_PAGE) break;
  }
  return collected;
}

export function findLatestTrustedStickyComment(
  params: FindLatestStickyCommentParams,
): GitHubCommentRecord | undefined {
  const { comments, markers, requireBotType, extraBaseLogins } = params;
  const botOpts = {
    ...(requireBotType !== undefined ? { requireBotType } : {}),
    ...(extraBaseLogins !== undefined ? { extraBaseLogins } : {}),
  };
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (
      isTrustedAutomationBotComment(comment, botOpts) &&
      typeof comment?.body === "string" &&
      markers.some((marker) => comment.body?.includes(marker))
    ) {
      return comment;
    }
  }
  return undefined;
}

export async function upsertIssueComment(
  params: UpsertIssueCommentParams,
): Promise<UpsertCommentResult> {
  const { github, repo, issueNumber, body, existingCommentId } = params;
  const tolerateNotFound = params.tolerateNotFound ?? false;
  const tolerateForbidden = params.tolerateForbidden ?? true;
  if (
    typeof existingCommentId === "number" &&
    Number.isInteger(existingCommentId) &&
    existingCommentId > 0
  ) {
    try {
      await github.rest.issues.updateComment({
        ...repo,
        comment_id: existingCommentId,
        body,
      });
      return { id: existingCommentId, action: "updated" };
    } catch (error) {
      const canFallback =
        (tolerateNotFound && isHttpStatus(error, 404)) ||
        (tolerateForbidden && isHttpStatus(error, 403));
      if (!canFallback) throw error;
    }
  }
  const created = await github.rest.issues.createComment({
    ...repo,
    issue_number: issueNumber,
    body,
  });
  const createdId =
    typeof created?.data?.id === "number" ? created.data.id : null;
  return { id: createdId, action: "created" };
}

export async function upsertStickyComment(
  params: UpsertStickyCommentParams,
): Promise<UpsertCommentResult> {
  const comments =
    params.comments ??
    (await listIssueComments({
      github: params.github,
      repo: params.repo,
      issueNumber: params.issueNumber,
      ...(params.maxPages !== undefined ? { maxPages: params.maxPages } : {}),
    }));
  const existing = findLatestTrustedStickyComment({
    comments,
    markers: params.markers,
    ...(params.requireBotType !== undefined
      ? { requireBotType: params.requireBotType }
      : {}),
    ...(params.extraBaseLogins !== undefined
      ? { extraBaseLogins: params.extraBaseLogins }
      : {}),
  });
  const existingId =
    typeof existing?.id === "number" && Number.isInteger(existing.id)
      ? existing.id
      : null;
  return upsertIssueComment({
    github: params.github,
    repo: params.repo,
    issueNumber: params.issueNumber,
    body: params.body,
    existingCommentId: existingId,
    ...(params.tolerateNotFound !== undefined
      ? { tolerateNotFound: params.tolerateNotFound }
      : {}),
    ...(params.tolerateForbidden !== undefined
      ? { tolerateForbidden: params.tolerateForbidden }
      : {}),
  });
}

export async function ensureOpenPullRequest(
  params: EnsureOpenPullRequestParams,
): Promise<{ readonly number: number; readonly created: boolean }> {
  const pulls = params.github.rest.pulls;
  if (!pulls) {
    throw new Error("ensureOpenPullRequest requires github.rest.pulls");
  }
  const run = params.retry ?? (<T>(fn: () => Promise<T>) => fn());
  const existing = await run(() =>
    pulls.list({
      ...params.repo,
      head: `${params.repo.owner}:${params.head}`,
      state: "open",
      per_page: 1,
    }),
  );
  if (existing.data.length > 0 && existing.data[0]) {
    return { number: existing.data[0].number, created: false };
  }
  const created = await run(() =>
    pulls.create({
      ...params.repo,
      title: params.title,
      head: params.head,
      base: params.base,
      body: params.body,
    }),
  );
  return { number: created.data.number, created: true };
}
