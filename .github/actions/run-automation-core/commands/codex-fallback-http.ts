/**
 * GitHub REST HTTP transport helpers for `await-codex-fallback`.
 */

import { parseNextLink } from "#automation-core";

const MAX_LIST_PAGES = 50;

export interface NormalizedComment {
  readonly id: number | string | undefined;
  readonly body: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly user: {
    readonly id: unknown;
    readonly login: string;
    readonly type: string;
  };
}

function isSameOrigin(baseUrl: string, nextUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === new URL(nextUrl).origin;
  } catch {
    return false;
  }
}

function githubHeaders(
  token: string,
  jsonBody = false,
): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    ...(jsonBody ? { "Content-Type": "application/json" } : {}),
  };
}

function normalizeComment(raw: Record<string, unknown>): NormalizedComment {
  const user =
    raw.user && typeof raw.user === "object"
      ? (raw.user as Record<string, unknown>)
      : {};
  return {
    id:
      typeof raw.id === "number" || typeof raw.id === "string"
        ? raw.id
        : undefined,
    body: typeof raw.body === "string" ? raw.body : "",
    created_at: typeof raw.created_at === "string" ? raw.created_at : "",
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
    user: {
      id: user.id,
      login: typeof user.login === "string" ? user.login : "",
      type: typeof user.type === "string" ? user.type : "",
    },
  };
}

export interface PullRequestReadParams {
  readonly fetchImpl: typeof fetch;
  readonly apiBaseUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly token: string;
}

type FetchFailure = {
  readonly ok: false;
  readonly status: number;
  readonly error: string;
};

/** Read a pull request's list; `complete` is false when not every page could be read. */
export async function fetchPullRequestList(
  params: PullRequestReadParams,
  resource: string,
): Promise<
  | {
      readonly ok: true;
      readonly items: readonly Record<string, unknown>[];
      readonly complete: boolean;
    }
  | FetchFailure
> {
  const { fetchImpl, apiBaseUrl, owner, repo, token } = params;
  const items: Record<string, unknown>[] = [];
  let url: string | null =
    `${apiBaseUrl}/repos/${owner}/${repo}/${resource}?per_page=100`;

  for (let page = 0; page < MAX_LIST_PAGES && url !== null; page += 1) {
    try {
      const response: Response = await fetchImpl(url, {
        method: "GET",
        headers: githubHeaders(token),
      });
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}`,
        };
      }
      const data = (await response.json()) as unknown;
      if (!Array.isArray(data)) {
        return {
          ok: false,
          status: response.status,
          error: `${resource} response was not an array`,
        };
      }
      for (const raw of data) {
        items.push(
          raw && typeof raw === "object"
            ? (raw as Record<string, unknown>)
            : {},
        );
      }
      const nextUrl = parseNextLink(response.headers?.get?.("link") ?? null);
      if (nextUrl && !isSameOrigin(apiBaseUrl, nextUrl)) {
        return { ok: true, items, complete: false };
      }
      url = nextUrl;
    } catch (error) {
      return {
        ok: false,
        status: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return { ok: true, items, complete: url === null };
}

export async function fetchPrComments(params: PullRequestReadParams): Promise<
  | {
      readonly ok: true;
      readonly status: 200;
      readonly comments: NormalizedComment[];
    }
  | FetchFailure
> {
  const list = await fetchPullRequestList(
    params,
    `issues/${params.prNumber}/comments`,
  );
  return list.ok
    ? { ok: true, status: 200, comments: list.items.map(normalizeComment) }
    : list;
}

export async function postPrComment(params: {
  readonly fetchImpl: typeof fetch;
  readonly apiBaseUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly token: string;
  readonly body: string;
}): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly error: string;
}> {
  const { fetchImpl, apiBaseUrl, owner, repo, prNumber, token, body } = params;
  const url = `${apiBaseUrl}/repos/${owner}/${repo}/issues/${prNumber}/comments`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: githubHeaders(token, true),
      body: JSON.stringify({ body }),
    });
    return response.ok
      ? { ok: true, status: response.status, error: "" }
      : {
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}`,
        };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
