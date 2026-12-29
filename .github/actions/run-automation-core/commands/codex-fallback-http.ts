import { buildGithubApiHeaders, parseNextLink } from "#automation-core";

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

function normalizeComment(raw: Record<string, unknown>): NormalizedComment {
  const user =
    raw.user && typeof raw.user === "object" ? (raw.user as Record<string, unknown>) : {};
  return {
    id: typeof raw.id === "number" || typeof raw.id === "string" ? raw.id : undefined,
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

type ListPage = {
  readonly ok: true;
  readonly items: readonly Record<string, unknown>[];
  readonly nextUrl: string | null;
};

async function fetchListPage(
  params: PullRequestReadParams,
  resource: string,
  url: string,
): Promise<ListPage | FetchFailure> {
  const { fetchImpl, token } = params;
  try {
    const response: Response = await fetchImpl(url, {
      method: "GET",
      headers: buildGithubApiHeaders({ token }),
    });
    const { status } = response;
    if (!response.ok) return { ok: false, status, error: `HTTP ${status}` };
    const data = (await response.json()) as unknown;
    if (!Array.isArray(data)) {
      return { ok: false, status, error: `${resource} response was not an array` };
    }
    return {
      ok: true,
      items: data.map((raw) => (raw && typeof raw === "object" ? raw : {})),
      nextUrl: parseNextLink(response.headers?.get?.("link") ?? null),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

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
  const { apiBaseUrl, owner, repo } = params;
  const items: Record<string, unknown>[] = [];
  let url: string | null = `${apiBaseUrl}/repos/${owner}/${repo}/${resource}?per_page=100`;

  for (let page = 0; page < MAX_LIST_PAGES && url !== null; page += 1) {
    const result = await fetchListPage(params, resource, url);
    if (!result.ok) return result;
    items.push(...result.items);
    if (result.nextUrl && !isSameOrigin(apiBaseUrl, result.nextUrl)) {
      return { ok: true, items, complete: false };
    }
    url = result.nextUrl;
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
  const list = await fetchPullRequestList(params, `issues/${params.prNumber}/comments`);
  return list.ok ? { ok: true, status: 200, comments: list.items.map(normalizeComment) } : list;
}

export async function postPrComment(
  params: PullRequestReadParams & { readonly body: string },
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly error: string;
}> {
  const { fetchImpl, apiBaseUrl, owner, repo, prNumber, token, body } = params;
  const url = `${apiBaseUrl}/repos/${owner}/${repo}/issues/${prNumber}/comments`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: buildGithubApiHeaders({ token, jsonBody: true }),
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
