import { parseNextLink } from "#automation-core/runtime";

import type { PlannedWorkflowDispatch } from "./types.ts";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const HTTP_NOT_FOUND = 404;
const HTTP_NO_CONTENT = 204;
const MAX_REPO_PAGES = 50;

export interface GitHubClientConfig {
  readonly token: string;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface JsonResponseResult {
  readonly data: unknown;
  readonly nextUrl: string | undefined;
  readonly status: number;
}

export interface WorkflowDispatcher {
  dispatchFreshWorkflow(dispatch: PlannedWorkflowDispatch): Promise<void>;
}

interface OrgRepositoryResponse {
  readonly name?: string;
  readonly full_name?: string;
  readonly private?: boolean;
  readonly visibility?: string;
}

function buildRequestUrl(baseUrl: string, pathOrUrl: string): string {
  if (pathOrUrl.startsWith("https://") || pathOrUrl.startsWith("http://")) {
    return pathOrUrl;
  }
  return `${baseUrl}${pathOrUrl}`;
}

export async function requestGitHubJson(
  config: GitHubClientConfig,
  method: string,
  pathOrUrl: string,
  body?: unknown,
): Promise<JsonResponseResult> {
  const fetcher = config.fetchImpl ?? fetch;
  const baseUrl = (config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/u, "");
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${config.token}`,
    "x-github-api-version": GITHUB_API_VERSION,
  };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetcher(buildRequestUrl(baseUrl, pathOrUrl), init);
  if (
    response.status === HTTP_NO_CONTENT ||
    (response.status === HTTP_NOT_FOUND && (method === "GET" || method === "DELETE"))
  ) {
    return { data: null, nextUrl: undefined, status: response.status };
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw Object.assign(
      new Error(
        `${method} ${pathOrUrl.split("?")[0]} failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      ),
      { status: response.status },
    );
  }
  return {
    data: await response.json(),
    nextUrl: parseNextLink(response.headers.get("link")) ?? undefined,
    status: response.status,
  };
}

function recordRepositoryVisibility(
  map: Record<string, string>,
  repo: OrgRepositoryResponse,
): void {
  const visibility =
    typeof repo.visibility === "string" && repo.visibility.trim().length > 0
      ? repo.visibility.trim().toLowerCase()
      : repo.private
        ? "private"
        : "public";
  if (typeof repo.name === "string" && repo.name.trim().length > 0) {
    map[repo.name.trim()] = visibility;
  }
  if (typeof repo.full_name === "string" && repo.full_name.trim().length > 0) {
    map[repo.full_name.trim()] = visibility;
  }
}

export async function listOrgRepositoryVisibility(
  config: GitHubClientConfig,
  organization: string,
): Promise<Readonly<Record<string, string>>> {
  const encodedOrg = encodeURIComponent(organization);
  const visibilityMap: Record<string, string> = {};
  let nextPath: string | undefined = `/orgs/${encodedOrg}/repos?per_page=100&type=all`;

  for (let page = 0; page < MAX_REPO_PAGES && nextPath !== undefined; page += 1) {
    const response = await requestGitHubJson(config, "GET", nextPath);
    if (!Array.isArray(response.data)) {
      throw new Error(`GET /orgs/${organization}/repos returned non-array payload`);
    }
    for (const repo of response.data as OrgRepositoryResponse[]) {
      recordRepositoryVisibility(visibilityMap, repo);
    }
    nextPath = response.nextUrl;
  }

  if (nextPath !== undefined) {
    throw new Error(`GET /orgs/${organization}/repos exceeded ${MAX_REPO_PAGES} pages`);
  }
  return Object.freeze(visibilityMap);
}

export class GitHubWorkflowDispatcher implements WorkflowDispatcher {
  readonly #config: GitHubClientConfig;

  constructor(config: GitHubClientConfig) {
    this.#config = config;
  }

  async dispatchFreshWorkflow(dispatch: PlannedWorkflowDispatch): Promise<void> {
    const workflowId = encodeURIComponent(String(dispatch.workflowId));
    await requestGitHubJson(
      this.#config,
      "POST",
      `/repos/${dispatch.repo}/actions/workflows/${workflowId}/dispatches`,
      { ref: dispatch.ref },
    );
  }
}
