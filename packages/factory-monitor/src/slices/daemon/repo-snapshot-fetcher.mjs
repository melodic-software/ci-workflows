/**
 * Conditional-ETag REST + GraphQL PR snapshot fetcher for `slices/daemon`.
 */

import { parseGitHubPrSnapshot } from "../../../../factory-core/src/index.mjs";

/** @typedef {import("../../shared/types.js").MonitoredRepoConfig} MonitoredRepoConfig */
/** @typedef {import("../../shared/types.js").RepoSnapshotInput} RepoSnapshotInput */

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

/**
 * Normalize REST PR detail `mergeable` + `mergeable_state`, preserving `"UNKNOWN"` until established.
 * @param {Record<string, unknown> | null | undefined} prDetail
 * @returns {"MERGEABLE" | "CONFLICTING" | "UNKNOWN"}
 */
function normalizeRestMergeable(prDetail) {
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

/**
 * Derive conservative review decision from REST PR detail + reviews when GraphQL metadata is unavailable.
 * @param {Record<string, unknown> | null | undefined} prDetail
 * @param {readonly Record<string, unknown>[]} rawReviews
 * @returns {string}
 */
function deriveRestReviewDecision(prDetail, rawReviews) {
  /** @type {Map<string, string>} */
  const latestByUser = new Map();
  for (const rev of rawReviews) {
    const login =
      rev?.user && typeof rev.user === "object"
        ? /** @type {Record<string, unknown>} */ (rev.user).login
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
 * @param {ReturnType<typeof import("./github-etag-client.mjs").createGitHubEtagClient>} client
 * @param {MonitoredRepoConfig} target
 * @param {string} observedAt
 * @returns {Promise<RepoSnapshotInput>}
 */
export async function fetchRepoSnapshot(client, target, observedAt) {
  const { owner, repo } = target;
  const pullsRes = await client.getJson(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=50`,
  );
  const rawPulls = Array.isArray(pullsRes.data) ? pullsRes.data : [];

  /** @type {Map<number, Record<string, unknown>>} */
  const graphqlByNumber = new Map();
  if (
    rawPulls.length > 0 &&
    client.hasToken &&
    typeof client.postGraphql === "function"
  ) {
    try {
      const gql = /** @type {Record<string, unknown>} */ (
        await client.postGraphql(GRAPHQL_OPEN_PRS_QUERY, { owner, repo })
      );
      const nodes =
        /** @type {{ repository?: { pullRequests?: { nodes?: Record<string, unknown>[] } } }} */ (
          gql
        )?.repository?.pullRequests?.nodes ?? [];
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
  for (const pr of rawPulls) {
    const sha = pr?.head?.sha;
    if (typeof pr?.number !== "number" || typeof sha !== "string") continue;
    const checksRes = await client.getJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
    );
    const checkRuns = Array.isArray(checksRes.data?.check_runs)
      ? /** @type {Record<string, unknown>[]} */ (checksRes.data.check_runs)
      : [];

    const gqlNode = graphqlByNumber.get(pr.number);
    let mergeable =
      typeof gqlNode?.mergeable === "string"
        ? gqlNode.mergeable
        : normalizeRestMergeable(pr);
    let reviewDecision =
      typeof gqlNode?.reviewDecision === "string" ? gqlNode.reviewDecision : "";
    const gqlThreads =
      /** @type {{ reviewThreads?: { nodes?: Record<string, unknown>[] } }} */ (
        gqlNode
      )?.reviewThreads?.nodes;
    const reviewThreads = Array.isArray(gqlThreads) ? gqlThreads : [];

    if (!gqlNode) {
      const detailRes = await client.getJson(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr.number}`,
      );
      const detail =
        detailRes.data &&
        typeof detailRes.data === "object" &&
        !Array.isArray(detailRes.data)
          ? /** @type {Record<string, unknown>} */ (detailRes.data)
          : null;
      mergeable = normalizeRestMergeable(detail);
      const reviewsRes = await client.getJson(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pr.number}/reviews?per_page=100`,
      );
      const rawReviews = Array.isArray(reviewsRes.data)
        ? /** @type {Record<string, unknown>[]} */ (reviewsRes.data)
        : [];
      reviewDecision = deriveRestReviewDecision(detail, rawReviews);
    }

    prs.push(
      parseGitHubPrSnapshot({
        number: pr.number,
        headSha: sha,
        baseRef: pr.base?.ref ?? target.defaultBranch ?? "main",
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

  const maxConcurrent = target.maxConcurrent ?? 4;

  return Object.freeze({
    owner,
    repo,
    observedAt,
    prs: Object.freeze(prs),
    activeWipSlots: prs.length,
    maxConcurrent,
  });
}
