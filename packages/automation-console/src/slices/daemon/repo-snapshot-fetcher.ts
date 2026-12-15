/**
 * Conditional-ETag REST + GraphQL PR snapshot fetcher for `slices/daemon`.
 */

import { parseGitHubPrSnapshot } from "@melodic-software/automation-core";
import { prepareRawPrSnapshotPayload } from "../../shared/pr-normalization.ts";
import type {
  CoverageGap,
  MonitoredRepoConfig,
  PrTimestampInput,
  RepoConventionSummary,
  RepoSnapshotInput,
} from "../../shared/types.ts";
import { deduplicateLatestCheckRuns } from "./check-run-dedupe.ts";
import type { GitHubEtagClient } from "./github-etag-client.ts";
import {
  slimCheckRunsResponse,
  slimOpenPulls,
  slimPullDetail,
  slimPullReviews,
} from "./github-payload-slim.ts";

import { fetchOpenIssueSignals } from "./issue-signals.ts";

export { deduplicateLatestCheckRuns };

const GRAPHQL_OPEN_PRS_QUERY = `
query MonitorOpenPrs($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes {
        number
        headRefOid
        mergeable
        reviewDecision
        reviewThreads(first: 100) {
          pageInfo { hasNextPage }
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

function normalizeRestMergeable(
  prDetail: Record<string, unknown> | null | undefined,
): "MERGEABLE" | "CONFLICTING" | "UNKNOWN" {
  if (!prDetail || typeof prDetail !== "object") return "UNKNOWN";
  const mergeableState =
    typeof prDetail.mergeable_state === "string"
      ? prDetail.mergeable_state.toLowerCase()
      : "";
  if (mergeableState === "dirty") return "CONFLICTING";
  if (typeof prDetail.mergeable === "boolean") {
    return prDetail.mergeable ? "MERGEABLE" : "CONFLICTING";
  }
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
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&sort=updated&direction=desc&per_page=50`,
    { project: slimOpenPulls },
  );
  const rawPulls = Array.isArray(pullsRes.data) ? pullsRes.data : [];

  const gaps: CoverageGap[] = [];
  if (
    pullsRes.hasNextPage ||
    (pullsRes.hasNextPage === undefined && rawPulls.length >= 50)
  )
    gaps.push({
      source: "Pull requests",
      reason: "Only the first 50 updated PRs were read",
    });
  const graphqlByNumber = new Map<number, Record<string, unknown>>();
  if (
    rawPulls.length > 0 &&
    client.hasToken &&
    typeof client.postGraphql === "function"
  ) {
    try {
      const gql = await client.postGraphql<{
        repository?: {
          pullRequests?: {
            nodes?: Record<string, unknown>[];
            pageInfo?: { hasNextPage: boolean };
          };
        };
      }>(GRAPHQL_OPEN_PRS_QUERY, { owner, repo });
      const page = gql?.repository?.pullRequests;
      const nodes = page?.nodes ?? [];
      if (page?.pageInfo?.hasNextPage && !gaps.length)
        gaps.push({
          source: "Pull requests",
          reason: "More PRs than this page contains",
        });
      for (const node of nodes) {
        if (typeof node?.number === "number") {
          if (graphqlByNumber.has(node.number))
            gaps.push({
              source: "Pull requests",
              pr: node.number,
              reason: "Duplicate PR in review data",
            });
          graphqlByNumber.set(node.number, node);
        }
      }
      if (nodes.some((n) => !rawPulls.some((pr) => pr.number === n?.number)))
        gaps.push({
          source: "Pull requests",
          reason: "PR lists changed during collection",
        });
    } catch {
      graphqlByNumber.clear();
    }
  }

  const seenNumbers = new Set<number>();
  const prs = [];
  const prTimestamps: PrTimestampInput[] = [];
  for (const pr of rawPulls) {
    const head = pr?.head as Record<string, unknown> | undefined;
    const base = pr?.base as Record<string, unknown> | undefined;
    const sha = head?.sha;
    if (
      typeof pr?.number !== "number" ||
      typeof sha !== "string" ||
      !sha ||
      seenNumbers.has(pr.number)
    ) {
      gaps.push({ source: "Pull requests", reason: "Invalid or duplicate PR" });
      continue;
    }
    seenNumbers.add(pr.number);
    const number = pr.number;
    const incomplete = (source: string, reason: string) =>
      gaps.push({ source, pr: number, reason });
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
      total_count?: number;
      check_runs?: Record<string, unknown>[];
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
      { project: slimCheckRunsResponse },
    );
    const rawCheckRuns = Array.isArray(checksRes.data?.check_runs)
      ? checksRes.data.check_runs
      : [];
    const total = checksRes.data?.total_count;
    if (
      !Array.isArray(checksRes.data?.check_runs) ||
      checksRes.hasNextPage ||
      (typeof total === "number"
        ? total > rawCheckRuns.length
        : checksRes.hasNextPage === undefined && rawCheckRuns.length >= 100)
    )
      incomplete("Checks", `Only ${rawCheckRuns.length} check runs observed`);
    const checkRuns = deduplicateLatestCheckRuns(rawCheckRuns);

    const record = graphqlByNumber.get(pr.number);
    const sameHead = record?.headRefOid === sha;
    if (record && !sameHead)
      incomplete("Reviews", "PR head changed or could not be verified");
    const gqlNode = sameHead ? record : undefined;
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

    if (gqlNode) {
      const connection = gqlNode.reviewThreads as
        | { pageInfo?: { hasNextPage?: boolean } }
        | undefined;
      if (
        !Array.isArray(gqlThreads) ||
        connection?.pageInfo?.hasNextPage === undefined ||
        connection.pageInfo.hasNextPage ||
        reviewThreads.some((thread) => !thread)
      )
        incomplete(
          "Threads",
          `Review threads incomplete (${reviewThreads.length} read)`,
        );
    }
    if (!record) {
      incomplete("Threads", "Review threads unavailable · REST fallback");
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
      if (
        reviewsRes.hasNextPage ||
        (reviewsRes.hasNextPage === undefined && rawReviews.length >= 100)
      ) {
        incomplete("Reviews", `Only ${rawReviews.length} reviews read`);
        reviewDecision = "";
      } else reviewDecision = deriveRestReviewDecision(detail, rawReviews);
    }

    prs.push(
      parseGitHubPrSnapshot(
        prepareRawPrSnapshotPayload({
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
      ),
    );
  }

  const { openReadyIssues, unattendedMergeDemotions } =
    await fetchOpenIssueSignals(client, owner, repo, gaps, onWarning);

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
    ...(target.maxConcurrent === undefined ? { defaultLimit: true } : {}),
    ...(gaps.length ? { gaps: Object.freeze(gaps) } : {}),
    ...(convention ? { convention } : {}),
    ...(unattendedMergeDemotions.length > 0
      ? { unattendedMergeDemotions }
      : {}),
  });
}
