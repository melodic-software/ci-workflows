export const GITHUB_API_VERSION = "2022-11-28";
/** Largest page that GitHub REST lists and GraphQL connections return. */
export const GITHUB_MAX_PAGE_SIZE = 100;
export const GITHUB_JSON_ACCEPT = "application/vnd.github+json";

export interface GithubApiHeadersOptions {
  readonly token?: string | undefined;
  readonly accept?: string | undefined;
  readonly jsonBody?: boolean | undefined;
  readonly userAgent?: string | undefined;
  readonly includeApiVersion?: boolean | undefined;
}

export function buildGithubApiHeaders(
  options: GithubApiHeadersOptions = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: options.accept ?? GITHUB_JSON_ACCEPT,
  };
  if (options.includeApiVersion ?? true) {
    headers["X-GitHub-Api-Version"] = GITHUB_API_VERSION;
  }
  const token = options.token?.trim() ?? "";
  if (token.length > 0) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.jsonBody) {
    headers["Content-Type"] = "application/json";
  }
  const userAgent = options.userAgent?.trim() ?? "";
  if (userAgent.length > 0) {
    headers["User-Agent"] = userAgent;
  }
  return headers;
}
