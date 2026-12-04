/**
 * Pure Policy Pass: evaluates whether a pull request from the factory PR pipeline
 * should arm auto-merge, enqueue into a merge queue, squash-merge directly (when CLEAN),
 * disarm an existing auto-merge request, or skip. Zero Node builtins, zero I/O.
 */

import {
  buildDequeuePullRequestMutation,
  buildDisableAutoMergeMutation,
  buildEnableAutoMergeMutation,
  buildEnqueuePullRequestMutation,
  buildMergePullRequestMutation,
  SHA_PATTERN,
} from "./auto-merge-graphql.mjs";

/** @typedef {import("../../shared/policy-types.js").AutoMergeStatus} AutoMergeStatus */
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

const READY_MERGE_STATES = new Set(["CLEAN", "UNSTABLE", "HAS_HOOKS"]);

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
    mergeStateStatus:
      typeof node.mergeStateStatus === "string" ? node.mergeStateStatus : "",
    isInMergeQueue: Boolean(node.isInMergeQueue),
    hasMergeQueue: node.mergeQueue !== null && node.mergeQueue !== undefined,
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
 * Build an immutable `AutoMergeEligibilityResult`.
 * @param {AutoMergeStatus} status
 * @param {string} reason
 * @param {{
 *   readonly shouldDisable?: boolean;
 *   readonly shouldDequeue?: boolean;
 *   readonly blockingReasons?: readonly string[];
 *   readonly matchedHoldLabels?: readonly string[];
 *   readonly unresolvedThreadCount?: number;
 *   readonly mutation?: AutoMergeMutationSpec | null;
 * }} [extra]
 * @returns {AutoMergeEligibilityResult}
 */
function makeResult(status, reason, extra = {}) {
  return Object.freeze({
    status,
    shouldEnable: status === "eligible",
    shouldDisable: extra.shouldDisable ?? status === "disarm",
    shouldDequeue: extra.shouldDequeue ?? status === "dequeue",
    shouldEnqueue: status === "enqueue",
    shouldMerge: status === "merge",
    reason,
    blockingReasons: Object.freeze(extra.blockingReasons ?? []),
    matchedHoldLabels: Object.freeze(extra.matchedHoldLabels ?? []),
    unresolvedThreadCount: extra.unresolvedThreadCount ?? 0,
    mutation: extra.mutation ?? null,
  });
}

/**
 * Evaluate whether a PR should arm auto-merge, enqueue, squash-merge, disarm, or skip.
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
    return makeResult("skipped", blockingReasons.join("; "), {
      blockingReasons,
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

  const prId = typeof resolvedPr.id === "string" ? resolvedPr.id.trim() : "";
  if (blockingReasons.length > 0) {
    const canMutate =
      mergeEnabled === true &&
      (!resolvedPr.state || resolvedPr.state === "OPEN") &&
      prId !== "";
    const shouldDequeue = canMutate && resolvedPr.isInMergeQueue === true;
    const shouldDisable = canMutate && resolvedPr.autoMergeEnabled === true;
    const status = shouldDequeue
      ? "dequeue"
      : shouldDisable
        ? "disarm"
        : "skipped";
    const mutation = shouldDequeue
      ? buildDequeuePullRequestMutation({ pullRequestId: prId })
      : shouldDisable
        ? buildDisableAutoMergeMutation({ pullRequestId: prId })
        : null;
    return makeResult(status, blockingReasons.join("; "), {
      shouldDisable,
      shouldDequeue,
      blockingReasons,
      matchedHoldLabels,
      unresolvedThreadCount: Math.max(0, unresolvedThreadCount),
      mutation,
    });
  }

  if (resolvedPr.isInMergeQueue === true) {
    return makeResult(
      "already-queued",
      "pull request is already in the merge queue",
      { unresolvedThreadCount },
    );
  }

  if (prId === "") {
    const missingId = "pull request GraphQL node id is missing";
    return makeResult("skipped", missingId, {
      blockingReasons: [missingId],
      unresolvedThreadCount,
    });
  }

  const mergeState = String(resolvedPr.mergeStateStatus ?? "")
    .trim()
    .toUpperCase();
  if (READY_MERGE_STATES.has(mergeState)) {
    if (resolvedPr.hasMergeQueue === true) {
      return makeResult(
        "enqueue",
        `pull request is ${mergeState} with a merge queue configured`,
        {
          unresolvedThreadCount,
          mutation: buildEnqueuePullRequestMutation({
            pullRequestId: prId,
            expectedHeadOid: normalizedHeadSha,
          }),
        },
      );
    }
    return makeResult(
      "merge",
      `pull request is ${mergeState} without a merge queue`,
      {
        unresolvedThreadCount,
        mutation: buildMergePullRequestMutation({
          pullRequestId: prId,
          expectedHeadOid: normalizedHeadSha,
        }),
      },
    );
  }

  if (resolvedPr.autoMergeEnabled === true) {
    return makeResult(
      "already-armed",
      "auto-merge is already enabled on this pull request",
      { unresolvedThreadCount },
    );
  }

  return makeResult("eligible", "all auto-merge eligibility gates passed", {
    unresolvedThreadCount,
    mutation: buildEnableAutoMergeMutation({
      pullRequestId: prId,
      expectedHeadOid: normalizedHeadSha,
    }),
  });
}
