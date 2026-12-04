/**
 * Pure Policy Pass: evaluates whether a pull request that passed the factory PR pipeline
 * is eligible to arm GitHub's native squash auto-merge (`enablePullRequestAutoMerge`),
 * and constructs the SHA-bound GraphQL mutation payload.
 * Zero Node builtins, zero I/O.
 */

/** @typedef {import("../../shared/policy-types.js").AutoMergeEligibilityResult} AutoMergeEligibilityResult */
/** @typedef {import("../../shared/policy-types.js").AutoMergeMutationSpec} AutoMergeMutationSpec */
/** @typedef {import("../../shared/policy-types.js").AutoMergePrInput} AutoMergePrInput */

export const MERGE_HOLD_LABELS = Object.freeze([
  "needs-human",
  "needs-owner-decision",
  "security: outside-actor",
  "do-not-merge",
  "wip",
]);

const HOLD_LABEL_SET = new Set(
  MERGE_HOLD_LABELS.map((label) => label.toLowerCase()),
);
const SHA_PATTERN = /^[0-9a-f]{40}$/iu;

export const AUTO_MERGE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        id
        state
        isDraft
        isCrossRepository
        headRefOid
        headRepository {
          nameWithOwner
        }
        baseRepository {
          nameWithOwner
        }
        autoMergeRequest {
          enabledAt
        }
        labels(first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            name
          }
        }
        reviewThreads(first: 100) {
          totalCount
          pageInfo {
            hasNextPage
          }
          nodes {
            isResolved
          }
        }
      }
    }
  }
`.trim();

export const ENABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest {
        id
        autoMergeRequest {
          enabledAt
        }
      }
    }
  }
`.trim();

/**
 * Construct a SHA-bound `enablePullRequestAutoMerge` (`mergeMethod: SQUASH`) GraphQL mutation spec.
 * Fails closed when `pullRequestId` or a 40-hex `expectedHeadOid` is missing.
 * @param {{ readonly pullRequestId: string; readonly expectedHeadOid: string }} params
 * @returns {AutoMergeMutationSpec}
 */
export function buildEnableAutoMergeMutation({
  pullRequestId,
  expectedHeadOid,
}) {
  const id = typeof pullRequestId === "string" ? pullRequestId.trim() : "";
  if (id === "") {
    throw new Error("pullRequestId must be a non-empty string");
  }
  const headOid =
    typeof expectedHeadOid === "string" ? expectedHeadOid.trim() : "";
  if (!SHA_PATTERN.test(headOid)) {
    throw new Error("expectedHeadOid must be a 40-hex commit SHA");
  }
  return Object.freeze({
    query: ENABLE_AUTO_MERGE_MUTATION,
    variables: Object.freeze({
      pullRequestId: id,
      expectedHeadOid: headOid,
    }),
  });
}

/**
 * Normalize a raw GraphQL `repository.pullRequest` node into an `AutoMergePrInput`.
 * Fails closed (`reviewThreadsTruncated` / `labelsTruncated`) if pagination is incomplete.
 * @param {Record<string, any> | null | undefined} node
 * @returns {AutoMergePrInput | null}
 */
export function normalizeAutoMergePrNode(node) {
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    return null;
  }
  const rawLabels = Array.isArray(node.labels?.nodes) ? node.labels.nodes : [];
  /** @type {string[]} */
  const labels = [];
  for (const item of rawLabels) {
    const name =
      typeof item === "string"
        ? item
        : item && typeof item.name === "string"
          ? item.name
          : "";
    if (name !== "") labels.push(name);
  }

  const hasThreadNodes = Array.isArray(node.reviewThreads?.nodes);
  const threadNodes = hasThreadNodes ? node.reviewThreads.nodes : [];
  const unresolvedThreadCount = threadNodes.filter(
    (/** @type {any} */ t) => !t?.isResolved,
  ).length;

  return Object.freeze({
    id: typeof node.id === "string" ? node.id : "",
    state: typeof node.state === "string" ? node.state : "",
    isDraft: Boolean(node.isDraft),
    isCrossRepository: Boolean(node.isCrossRepository),
    headRepoFullName:
      typeof node.headRepository?.nameWithOwner === "string"
        ? node.headRepository.nameWithOwner
        : "",
    baseRepoFullName:
      typeof node.baseRepository?.nameWithOwner === "string"
        ? node.baseRepository.nameWithOwner
        : "",
    headRefOid: typeof node.headRefOid === "string" ? node.headRefOid : "",
    autoMergeEnabled:
      node.autoMergeRequest !== null && node.autoMergeRequest !== undefined,
    labels: Object.freeze(labels),
    labelsTruncated: Boolean(node.labels?.pageInfo?.hasNextPage),
    unresolvedThreadCount,
    reviewThreadsTruncated:
      !hasThreadNodes || Boolean(node.reviewThreads?.pageInfo?.hasNextPage),
  });
}

/**
 * Extract label strings cleanly from normalized or mixed label arrays.
 * @param {readonly unknown[] | undefined} labels
 * @returns {string[]}
 */
function extractLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  /** @type {string[]} */
  const names = [];
  for (const item of labels) {
    const name =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && "name" in item
          ? String(item.name ?? "")
          : "";
    if (name.trim() !== "") names.push(name.trim());
  }
  return names;
}

/**
 * Evaluate whether native squash auto-merge should be armed on a PR.
 * Fails closed on any missing signal, hold label, fork, draft, unresolved thread,
 * head SHA mismatch, or incomplete GraphQL pagination.
 * @param {{
 *   readonly mergeEnabled: boolean;
 *   readonly pipelineOutcome: string;
 *   readonly verifyHold: boolean;
 *   readonly headSha: string;
 *   readonly pr?: AutoMergePrInput | null;
 *   readonly pullRequest?: Record<string, any> | null;
 * }} params
 * @returns {AutoMergeEligibilityResult}
 */
export function evaluateAutoMergeEligibility({
  mergeEnabled,
  pipelineOutcome,
  verifyHold,
  headSha,
  pr,
  pullRequest,
}) {
  const resolvedPr =
    pr !== undefined ? pr : normalizeAutoMergePrNode(pullRequest);
  /** @type {string[]} */
  const blockingReasons = [];

  if (mergeEnabled !== true) {
    blockingReasons.push("stages.merge.enabled is false");
  }
  if (pipelineOutcome !== "pass") {
    blockingReasons.push(
      `pipeline-outcome is '${String(pipelineOutcome ?? "")}' (expected 'pass')`,
    );
  }
  if (verifyHold === true) {
    blockingReasons.push("verify-hold is true");
  }
  const normalizedHeadSha = typeof headSha === "string" ? headSha.trim() : "";
  if (!SHA_PATTERN.test(normalizedHeadSha)) {
    blockingReasons.push("head-sha is missing or not a 40-hex commit SHA");
  }

  if (resolvedPr === null || typeof resolvedPr !== "object") {
    blockingReasons.push("pull request metadata is unavailable");
    return Object.freeze({
      status: "skipped",
      shouldEnable: false,
      reason: blockingReasons.join("; "),
      blockingReasons: Object.freeze(blockingReasons),
      matchedHoldLabels: Object.freeze([]),
      unresolvedThreadCount: 0,
      mutation: null,
    });
  }

  if (resolvedPr.state && resolvedPr.state !== "OPEN") {
    blockingReasons.push(
      `pull request state is '${resolvedPr.state}' (expected OPEN)`,
    );
  }
  if (resolvedPr.isDraft === true) {
    blockingReasons.push("pull request is a draft");
  }

  const headRepo = String(resolvedPr.headRepoFullName ?? "").trim();
  const baseRepo = String(resolvedPr.baseRepoFullName ?? "").trim();
  const isFork =
    resolvedPr.isCrossRepository === true ||
    (baseRepo !== "" &&
      (headRepo === "" || headRepo.toLowerCase() !== baseRepo.toLowerCase()));
  if (isFork) {
    blockingReasons.push("pull request is from a fork");
  }

  const headRefOid = String(resolvedPr.headRefOid ?? "").trim();
  if (
    headRefOid !== "" &&
    SHA_PATTERN.test(normalizedHeadSha) &&
    headRefOid.toLowerCase() !== normalizedHeadSha.toLowerCase()
  ) {
    blockingReasons.push(
      `pull request headRefOid (${headRefOid.slice(0, 7)}) does not match reviewed head-sha (${normalizedHeadSha.slice(0, 7)})`,
    );
  }

  const labelNames = extractLabelNames(resolvedPr.labels);
  const matchedHoldLabels = labelNames.filter((name) =>
    HOLD_LABEL_SET.has(name.toLowerCase()),
  );
  if (matchedHoldLabels.length > 0) {
    blockingReasons.push(
      `merge-hold label(s) present: ${matchedHoldLabels.join(", ")}`,
    );
  }
  if (resolvedPr.labelsTruncated === true) {
    blockingReasons.push(
      "pull request labels list was truncated (fail-closed)",
    );
  }

  const rawUnresolved = resolvedPr.unresolvedThreadCount;
  const unresolvedThreadCount =
    typeof rawUnresolved === "number" &&
    Number.isInteger(rawUnresolved) &&
    rawUnresolved >= 0
      ? rawUnresolved
      : -1;
  if (unresolvedThreadCount < 0) {
    blockingReasons.push("unresolved review thread count is unknown");
  } else if (unresolvedThreadCount > 0) {
    blockingReasons.push(
      `${unresolvedThreadCount} unresolved review thread(s) remaining`,
    );
  }
  if (resolvedPr.reviewThreadsTruncated === true) {
    blockingReasons.push(
      "pull request reviewThreads list was truncated (fail-closed)",
    );
  }

  if (blockingReasons.length > 0) {
    return Object.freeze({
      status: "skipped",
      shouldEnable: false,
      reason: blockingReasons.join("; "),
      blockingReasons: Object.freeze(blockingReasons),
      matchedHoldLabels: Object.freeze(matchedHoldLabels),
      unresolvedThreadCount: Math.max(0, unresolvedThreadCount),
      mutation: null,
    });
  }

  if (resolvedPr.autoMergeEnabled === true) {
    return Object.freeze({
      status: "already-armed",
      shouldEnable: false,
      reason: "auto-merge is already enabled on this pull request",
      blockingReasons: Object.freeze([]),
      matchedHoldLabels: Object.freeze([]),
      unresolvedThreadCount,
      mutation: null,
    });
  }

  const prId = typeof resolvedPr.id === "string" ? resolvedPr.id.trim() : "";
  if (prId === "") {
    const missingId = "pull request GraphQL node id is missing";
    return Object.freeze({
      status: "skipped",
      shouldEnable: false,
      reason: missingId,
      blockingReasons: Object.freeze([missingId]),
      matchedHoldLabels: Object.freeze([]),
      unresolvedThreadCount,
      mutation: null,
    });
  }

  const mutation = buildEnableAutoMergeMutation({
    pullRequestId: prId,
    expectedHeadOid: normalizedHeadSha,
  });

  return Object.freeze({
    status: "eligible",
    shouldEnable: true,
    reason: "all auto-merge eligibility gates passed",
    blockingReasons: Object.freeze([]),
    matchedHoldLabels: Object.freeze([]),
    unresolvedThreadCount,
    mutation,
  });
}
