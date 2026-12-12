/**
 * Conditional-ETag REST + GraphQL PR snapshot fetcher for `slices/daemon`.
 */

import { parseGitHubPrSnapshot } from "@melodic-software/factory-core";
import type {
  MonitoredRepoConfig,
  PrTimestampInput,
  RepoConventionSummary,
  RepoSnapshotInput,
  UnattendedMergeDemotion,
} from "../../shared/types.ts";
import { deduplicateLatestCheckRuns } from "./check-run-dedupe.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import {
  extractUnattendedMergeDemotion,
  slimCheckRunsResponse,
  slimOpenPulls,
  slimPullDetail,
  slimPullReviews,
} from "./github-payload-slim.ts";

export { deduplicateLatestCheckRuns };

const GRAPHQL_OPEN_PRS_QUERY = `
query MonitorOpenPrs($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        mergeable
        reviewDecision
        reviewThreads(first: 100) {
          nodes {
            id
            isResolved
            isOutdated
            path
          }
        }
      }
    }
  }
}`;

const MAX_READY_ISSUE_PAGES = 5;

const GRAPHQL_OPEN_READY_ISSUES_QUERY = `
query MonitorOpenReadyIssues($owner: String!, $repo: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    issues(states: OPEN, first: 100, after: $endCursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        createdAt
        body
        issueFieldValues(first: 10) {
          nodes {
            ... on IssueFieldSingleSelectValue {
              name
              field { ... on IssueFieldSingleSelect { name } }
            }
          }
        }
      }
    }
  }
}`;

interface GraphqlIssuesPageResponse {
  readonly repository?: {
    readonly issues?: {
      readonly pageInfo?: {
        readonly hasNextPage?: unknown;
        readonly endCursor?: unknown;
      } | null;
      readonly nodes?: readonly (GraphqlIssueNode | null)[];
    } | null;
  } | null;
}

async function fetchOpenIssueSignals(
  client: GitHubEtagClient,
  owner: string,
  repo: string,
  onWarning?: (message: string) => void,
): Promise<{
  readonly openReadyIssues: number;
  readonly unattendedMergeDemotions: readonly UnattendedMergeDemotion[];
}> {
  if (!client.hasToken || typeof client.postGraphql !== "function") {
    return { openReadyIssues: 0, unattendedMergeDemotions: Object.freeze([]) };
  }
  let count = 0;
  const demotions: UnattendedMergeDemotion[] = [];
  let endCursor: string | null = null;
  try {
    for (let page = 0; page < MAX_READY_ISSUE_PAGES; page += 1) {
      const gqlIssues: GraphqlIssuesPageResponse =
        await client.postGraphql<GraphqlIssuesPageResponse>(
          GRAPHQL_OPEN_READY_ISSUES_QUERY,
          { owner, repo, endCursor },
        );
      const issues = gqlIssues?.repository?.issues;
      const nodes = issues?.nodes;
      if (Array.isArray(nodes)) {
        for (const node of nodes) {
          if (isGraphqlIssueAgentReady(node)) count += 1;
          const demotion = extractUnattendedMergeDemotion(node);
          if (demotion) demotions.push(demotion);
        }
      }
      const pageInfo = issues?.pageInfo;
      const hasNextPage = pageInfo?.hasNextPage === true;
      const nextCursor =
        typeof pageInfo?.endCursor === "string" && pageInfo.endCursor !== ""
          ? pageInfo.endCursor
          : null;
      if (!hasNextPage || nextCursor === null || nextCursor === endCursor) {
        break;
      }
      endCursor = nextCursor;
    }
    return {
      openReadyIssues: count,
      unattendedMergeDemotions: Object.freeze(demotions),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    onWarning?.(`agent-ready issues fetch failed: ${msg}`);
    return { openReadyIssues: 0, unattendedMergeDemotions: Object.freeze([]) };
  }
}

interface GraphqlIssueNode {
  readonly number?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly createdAt?: unknown;
  readonly body?: unknown;
  readonly issueFieldValues?: {
    readonly nodes?: readonly ({
      readonly name?: unknown;
      readonly field?: { readonly name?: unknown } | null;
    } | null)[];
  } | null;
}

function isGraphqlIssueAgentReady(node: GraphqlIssueNode | null): boolean {
  if (!node || typeof node !== "object") return false;
  const fields = node.issueFieldValues?.nodes ?? [];
  for (const fieldVal of fields) {
    const fieldName =
      typeof fieldVal?.field?.name === "string"
        ? fieldVal.field.name.trim().toLowerCase()
        : "";
    const optionName =
      typeof fieldVal?.name === "string"
        ? fieldVal.name.trim().toLowerCase()
        : "";
    if (fieldName === "work status" && optionName === "agent-ready") {
      return true;
    }
  }
  return false;
}

function normalizeRestMergeable(
  prDetail: Record<string, unknown> | null | undefined,
): "MERGEABLE" | "CONFLICTING" | "UNKNOWN" {
  if (!prDetail || typeof prDetail !== "object") return "UNKNOWN";
  const mergeableState =
    typeof prDetail.mergeable_state === "string"
      ? prDetail.mergeable_state.toLowerCase()
      : "";
  if (mergeableState === "dirty") return "CONFLICTING";
  if (prDetail.mergeable === true) return "MERGEABLE";
  if (prDetail.mergeable === false) return "CONFLICTING";
  return "UNKNOWN";
}

function deriveRestReviewDecision(
  prDetail: Record<string, unknown> | null | undefined,
  rawReviews: readonly Record<string, unknown>[],
): string {
  const latestByUser = new Map<string, string>();
  for (const rev of rawReviews) {
    const login =
      rev?.user && typeof rev.user === "object"
        ? (rev.user as Record<string, unknown>).login
        : null;
    const state = typeof rev?.state === "string" ? rev.state.toUpperCase() : "";
    if (
      typeof login === "string" &&
      (state === "APPROVED" ||
        state === "CHANGES_REQUESTED" ||
        state === "DISMISSED")
    ) {
      latestByUser.set(login, state);
    }
  }
  const states = [...latestByUser.values()];
  if (states.includes("CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
  const reqReviewers = Array.isArray(prDetail?.requested_reviewers)
    ? prDetail.requested_reviewers.length
    : 0;
  const reqTeams = Array.isArray(prDetail?.requested_teams)
    ? prDetail.requested_teams.length
    : 0;
  if (reqReviewers > 0 || reqTeams > 0) return "REVIEW_REQUIRED";
  if (states.includes("APPROVED")) return "APPROVED";
  return "";
}

/**
 * Fetch open PR snapshots for one repository via conditional ETag GitHub REST calls
 * enriched with GraphQL mergeability, review decision, and unresolved threads.
 */
export async function fetchRepoSnapshot(
  client: GitHubEtagClient,
  target: MonitoredRepoConfig,
  observedAt: string,
  convention?: RepoConventionSummary,
  onWarning?: (message: string) => void,
): Promise<RepoSnapshotInput> {
  const { owner, repo } = target;
  const pullsRes = await client.getJson<Record<string, unknown>[]>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=50`,
    { project: slimOpenPulls },
  );
  const rawPulls = Array.isArray(pullsRes.data) ? pullsRes.data : [];

  const graphqlByNumber = new Map<number, Record<string, unknown>>();
  if (
    rawPulls.length > 0 &&
    client.hasToken &&
    typeof client.postGraphql === "function"
  ) {
    try {
      const gql = await client.postGraphql<{
        repository?: {
          pullRequests?: { nodes?: Record<string, unknown>[] };
        };
      }>(GRAPHQL_OPEN_PRS_QUERY, { owner, repo });
      const nodes = gql?.repository?.pullRequests?.nodes ?? [];
      for (const node of nodes) {
        if (typeof node?.number === "number") {
          graphqlByNumber.set(node.number, node);
        }
      }
    } catch {
      graphqlByNumber.clear();
    }
  }

  const prs = [];
  const prTimestamps: PrTimestampInput[] = [];
  for (const pr of rawPulls) {
    const head = pr?.head as Record<string, unknown> | undefined;
    const base = pr?.base as Record<string, unknown> | undefined;
    const sha = head?.sha;
    if (typeof pr?.number !== "number" || typeof sha !== "string") continue;
    if (
      typeof pr.created_at === "string" ||
      typeof pr.updated_at === "string"
    ) {
      prTimestamps.push(
        Object.freeze({
          number: pr.number,
          ...(typeof pr.created_at === "string"
            ? { createdAt: pr.created_at }
            : {}),
          ...(typeof pr.updated_at === "string"
            ? { updatedAt: pr.updated_at }
            : {}),
        }),
      );
    }
    const checksRes = await client.getJson<{
      check_runs?: Record<string, unknown>[];
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
      { project: slimCheckRunsResponse },
    );
    const rawCheckRuns = Array.isArray(checksRes.data?.check_runs)
      ? checksRes.data.check_runs
      : [];
    const checkRuns = deduplicateLatestCheckRuns(rawCheckRuns);

    const gqlNode = graphqlByNumber.get(pr.number);
    let mergeable =
      typeof gqlNode?.mergeable === "string"
        ? gqlNode.mergeable
        : normalizeRestMergeable(pr);
    let reviewDecision =
      typeof gqlNode?.reviewDecision === "string" ? gqlNode.reviewDecision : "";
    const gqlThreads = (
      gqlNode as
        | { reviewThreads?: { nodes?: Record<string, unknown>[] } }
        | undefined
    )?.reviewThreads?.nodes;
    const reviewThreads = Array.isArray(gqlThreads) ? gqlThreads : [];

    if (!gqlNode) {
      const detailRes = await client.getJson<Record<string, unknown>>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr.number}`,
        { project: slimPullDetail },
      );
      const detail =
        detailRes.data &&
        typeof detailRes.data === "object" &&
        !Array.isArray(detailRes.data)
          ? detailRes.data
          : null;
      mergeable = normalizeRestMergeable(detail);
      const reviewsRes = await client.getJson<Record<string, unknown>[]>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr.number}/reviews?per_page=100`,
        { project: slimPullReviews },
      );
      const rawReviews = Array.isArray(reviewsRes.data) ? reviewsRes.data : [];
      reviewDecision = deriveRestReviewDecision(detail, rawReviews);
    }

    prs.push(
      parseGitHubPrSnapshot({
        number: pr.number,
        headSha: sha,
        baseRef:
          (typeof base?.ref === "string" ? base.ref : undefined) ??
          target.defaultBranch ??
          "main",
        state: "OPEN",
        isDraft: Boolean(pr.draft),
        mergeable,
        reviewDecision,
        checks: checkRuns.map((c) => ({
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
        })),
        reviewThreads,
        priorCommitRollups: [],
      }),
    );
  }

  const { openReadyIssues, unattendedMergeDemotions } =
    await fetchOpenIssueSignals(client, owner, repo, onWarning);

  const maxConcurrent = target.maxConcurrent ?? 4;

  return Object.freeze({
    owner,
    repo,
    observedAt,
    prs: Object.freeze(prs),
    ...(prTimestamps.length > 0
      ? { prTimestamps: Object.freeze(prTimestamps) }
      : {}),
    openReadyIssues,
    activeWipSlots: prs.length,
    maxConcurrent,
    ...(convention ? { convention } : {}),
    ...(unattendedMergeDemotions.length > 0
      ? { unattendedMergeDemotions }
      : {}),
  });
}
