/**
 * Conditional-ETag REST + GraphQL PR snapshot fetcher for `slices/daemon`.
 */

import { parseGitHubPrSnapshot } from "@melodic-software/factory-core";
import type {
  MonitoredRepoConfig,
  PrTimestampInput,
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";

const MAX_READY_ISSUES_PER_PAGE = 100;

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

const GRAPHQL_OPEN_READY_ISSUES_QUERY = `
query MonitorOpenReadyIssues($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    issues(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        labels(first: 25) {
          nodes {
            name
          }
        }
        issueFieldValues(first: 10) {
          nodes {
            ... on IssueFieldSingleSelectValue {
              name
              field {
                ... on IssueFieldSingleSelect {
                  name
                }
              }
            }
          }
        }
      }
    }
  }
}`;

interface GraphqlIssueNode {
  readonly number?: unknown;
  readonly labels?: {
    readonly nodes?: readonly ({ readonly name?: unknown } | null)[];
  } | null;
  readonly issueFieldValues?: {
    readonly nodes?: readonly ({
      readonly name?: unknown;
      readonly field?: { readonly name?: unknown } | null;
    } | null)[];
  } | null;
}

function isGraphqlIssueAgentReady(node: GraphqlIssueNode | null): boolean {
  if (!node || typeof node !== "object") return false;
  const labels = node.labels?.nodes ?? [];
  for (const label of labels) {
    if (
      typeof label?.name === "string" &&
      label.name.trim().toLowerCase() === "agent-ready"
    ) {
      return true;
    }
  }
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
    );
    const checkRuns = Array.isArray(checksRes.data?.check_runs)
      ? checksRes.data.check_runs
      : [];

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

  let openReadyIssues = 0;
  let countedViaGraphql = false;
  if (client.hasToken && typeof client.postGraphql === "function") {
    try {
      const gqlIssues = await client.postGraphql<{
        repository?: {
          issues?: { nodes?: (GraphqlIssueNode | null)[] };
        };
      }>(GRAPHQL_OPEN_READY_ISSUES_QUERY, { owner, repo });
      const nodes = gqlIssues?.repository?.issues?.nodes;
      if (Array.isArray(nodes)) {
        openReadyIssues = nodes.filter((node) =>
          isGraphqlIssueAgentReady(node),
        ).length;
        countedViaGraphql = true;
      }
    } catch {
      countedViaGraphql = false;
    }
  }

  if (!countedViaGraphql) {
    try {
      const issuesRes = await client.getJson<Record<string, unknown>[]>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&labels=agent-ready&per_page=${MAX_READY_ISSUES_PER_PAGE}`,
      );
      if (Array.isArray(issuesRes.data)) {
        openReadyIssues = issuesRes.data.filter(
          (item) =>
            item && typeof item === "object" && !("pull_request" in item),
        ).length;
      }
    } catch (error) {
      openReadyIssues = 0;
      const msg = error instanceof Error ? error.message : String(error);
      onWarning?.(`agent-ready issues fetch failed: ${msg}`);
    }
  }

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
  });
}
