import process from "node:process";

import { createRateLimitLatch } from "./rate-guard.mjs";
import {
  ATTEMPT_TIMEOUT_MS,
  conditionalReads,
  errorLabel,
  graphqlQuery,
  isFault,
  networkFailure,
  RESEND_ONCE,
  readStore,
  retryServerErrors,
} from "./retry-fetch.mjs";

export {
  conditionalReads,
  errorLabel,
  graphqlQuery,
  isFault,
  networkFailure,
  RESEND_ONCE,
  readStore,
  retryServerErrors,
};

export class GitHubError extends Error {
  constructor(status, what, detail = "") {
    super(`${what} failed with status ${status}`);
    this.name = "GitHubError";
    this.status = status;
    this.detail = detail;
  }
}

export async function responseDetail(response) {
  const header = (name) => response.headers?.get?.(name) ?? null;
  let text = "";
  try {
    text = await response.clone().text();
  } catch {}
  const fields = [
    `status=${response.status}`,
    ...["remaining", "reset", "resource"].map(
      (key) => `x-ratelimit-${key}=${header(`x-ratelimit-${key}`) ?? "none"}`,
    ),
    ...(header("retry-after") === null
      ? []
      : [`retry-after=${header("retry-after")}`]),
    `body=${JSON.stringify(text.slice(0, 200))}`,
  ];
  return fields.join(" ").replaceAll("%", "%25");
}

export const ETAG = Symbol.for("github.etag");
export const LINK = Symbol.for("github.link");

export function nextLink(value) {
  const header = value?.[LINK];
  if (typeof header !== "string") return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(part);
    if (!match) continue;
    try {
      const parsed = new URL(match[1], "https://api.github.com");
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return null;
    }
  }
  return null;
}

export function createGitHub({
  token,
  apiUrl = "https://api.github.com",
  fetchImpl = fetch,
  onResponse,
  keepGraphQLErrors = false,
  sleep,
  random,
  log,
  now,
  attemptTimeoutMs,
  latch = createRateLimitLatch({ hold: true }),
  store = readStore(process.env.GITHUB_READ_STORE ?? ""),
}) {
  const send = conditionalReads(
    retryServerErrors(fetchImpl, {
      sleep,
      random,
      log,
      now,
      attemptTimeoutMs,
      latch,
      resendLimited: true,
    }),
    store,
  );
  return async function github(
    method,
    apiPath,
    body,
    headers = {},
    { signal, resendOnce = false } = {},
  ) {
    const response = await send(`${apiUrl}${apiPath}`, {
      [RESEND_ONCE]: resendOnce,
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    onResponse?.(response);
    if (!response.ok) {
      throw new GitHubError(
        response.status,
        `${method} ${apiPath}`,
        await responseDetail(response),
      );
    }
    const text = await response.text();
    if (headers.Accept !== undefined && !headers.Accept.includes("json")) {
      return text;
    }
    if (text === "") return null;
    const json = JSON.parse(text);
    if (
      !keepGraphQLErrors &&
      Array.isArray(json?.errors) &&
      json.errors.length > 0
    ) {
      throw new GitHubError(
        response.status,
        `${method} ${apiPath} (GraphQL errors)`,
      );
    }
    const link = response.headers.get("link");
    if (link && json !== null && typeof json === "object") {
      Object.defineProperty(json, LINK, { value: link });
    }
    const etag = response.headers.get("etag");
    if (etag && json !== null && typeof json === "object") {
      Object.defineProperty(json, ETAG, { value: etag });
    }
    return json;
  };
}

export const COMMIT_PULLS_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        associatedPullRequests(first: 100) {
          pageInfo { hasNextPage }
          nodes {
            number state isDraft mergedAt headRefName headRefOid baseRefName baseRefOid
            headRepository { nameWithOwner }
            author { __typename login ... on User { databaseId } ... on Bot { databaseId } }
            labels(first: 100) { nodes { name } pageInfo { hasNextPage } }
          }
        }
      }
    }
  }
}`;

export function commitPullsFromGraphQL(data) {
  const list = data?.repository?.object?.associatedPullRequests;
  if (
    !Array.isArray(list?.nodes) ||
    list.pageInfo?.hasNextPage !== false ||
    list.nodes.some(
      (node) =>
        !Array.isArray(node?.labels?.nodes) ||
        node.labels.pageInfo?.hasNextPage !== false,
    )
  ) {
    const pastPage =
      list?.pageInfo?.hasNextPage === true ||
      (Array.isArray(list?.nodes) &&
        list.nodes.some(
          (node) => node?.labels?.pageInfo?.hasNextPage === true,
        ));
    throw Object.assign(
      new Error("the commit's pull requests could not be read through GraphQL"),
      pastPage ? {} : { incomplete: true },
    );
  }
  return list.nodes.map((node) => ({
    number: node.number,
    state: node.state === "OPEN" ? "open" : "closed",
    draft: node.isDraft,
    merged_at: node.mergedAt ?? null,
    user: node.author
      ? {
          id: node.author.databaseId ?? null,
          login:
            node.author.__typename === "Bot"
              ? `${node.author.login}[bot]`
              : node.author.login,
          type: node.author.__typename,
        }
      : null,
    labels: node.labels.nodes.map((label) => ({ name: label.name })),
    head: {
      sha: node.headRefOid,
      ref: node.headRefName,
      repo: node.headRepository
        ? { full_name: node.headRepository.nameWithOwner }
        : null,
    },
    base: { ref: node.baseRefName, sha: node.baseRefOid },
  }));
}

export async function commitPulls({
  repository,
  sha,
  readRest,
  readGraphQL,
  log = (line) => console.log(line),
  timeoutMs = ATTEMPT_TIMEOUT_MS,
}) {
  try {
    const pulls = await readRest();
    if (Array.isArray(pulls)) return pulls;
    throw new Error("the answer is not a list");
  } catch (error) {
    if (error?.fallback === false) throw error;
    log(
      `::warning::the REST read of ${sha}'s pull requests failed (${errorLabel(error)}); falling back to GraphQL`,
    );
    const [owner, name] = repository.split("/");
    return commitPullsFromGraphQL(
      await readGraphQL(
        COMMIT_PULLS_QUERY,
        { owner, name, oid: sha },
        AbortSignal.timeout(timeoutMs),
      ),
    );
  }
}

export const graphQLReader = (github) => async (query, variables, signal) =>
  (await github("POST", "/graphql", { query, variables }, {}, { signal }))
    ?.data;
