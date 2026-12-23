/**
 * Snapshot and GraphQL payload normalization for `evaluate-auto-merge`.
 */

import type {
  CheckRunIR,
  CheckState,
  MergeableState,
  PrSnapshotIR,
  PullRequestMergeMethod,
  ReviewDecision,
  ReviewThreadIR,
} from "#automation-core";
import { SHA_PATTERN } from "#automation-core/types";

export const READY_MERGE_STATE_STATUSES = new Set([
  "CLEAN",
  "UNSTABLE",
  "HAS_HOOKS",
]);

export interface ParsedEvalContext {
  readonly snapshot: PrSnapshotIR;
  readonly labels: readonly string[];
  readonly pullRequestId: string;
  readonly normalizedHeadSha: string;
  readonly mergeStateStatus: string;
  readonly autoMergeEnabledOnPr: boolean;
  readonly inMergeQueue: boolean;
  readonly mergeQueueEnabled: boolean;
  readonly extraBlockingReasons: readonly string[];
  readonly hasStructuralBlock: boolean;
  readonly headBindingFailed: boolean;
}

export function asRecord(
  value: unknown,
): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

export function isExplicitTrue(value: unknown): boolean {
  return typeof value === "boolean" && value;
}

export function toCheckState(raw: unknown): CheckState {
  const s = String(raw ?? "").toUpperCase();
  if (
    s === "SUCCESS" ||
    s === "SKIPPED" ||
    s === "NEUTRAL" ||
    s === "PENDING"
  ) {
    return s;
  }
  return "FAILURE";
}

function toMergeableState(raw: unknown): MergeableState {
  const s = String(raw ?? "").toUpperCase();
  if (s === "MERGEABLE" || s === "CONFLICTING") return s;
  return "UNKNOWN";
}

function toReviewDecision(raw: unknown): ReviewDecision {
  const s = String(raw ?? "").toUpperCase();
  if (
    s === "APPROVED" ||
    s === "REVIEW_REQUIRED" ||
    s === "CHANGES_REQUESTED"
  ) {
    return s;
  }
  return null;
}

export function toMergeMethod(raw: unknown): PullRequestMergeMethod {
  const s = String(raw ?? "").toUpperCase();
  if (s === "MERGE" || s === "REBASE") return s;
  return "SQUASH";
}

function extractCheckRuns(
  prRec: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
): CheckRunIR[] {
  const rawChecks = prRec.checks ?? payload.checks;
  if (!Array.isArray(rawChecks)) return [];
  const checks: CheckRunIR[] = [];
  for (const item of rawChecks) {
    const rec = asRecord(item);
    if (rec === null) continue;
    checks.push({
      name: String(rec.name ?? "check"),
      kind: rec.kind === "code-review-gate" ? "code-review-gate" : "check",
      state: toCheckState(rec.state ?? rec.conclusion ?? rec.status),
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
    });
  }
  return checks;
}

function toUnresolvedThreadList(items: readonly unknown[]): ReviewThreadIR[] {
  const unresolved: ReviewThreadIR[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (rec === null) continue;
    if (isExplicitTrue(rec.resolved) || isExplicitTrue(rec.isResolved)) {
      continue;
    }
    unresolved.push({
      id: String(rec.id ?? ""),
      resolved: false,
      outdated: isExplicitTrue(rec.outdated) || isExplicitTrue(rec.isOutdated),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
    });
  }
  return unresolved;
}

function extractLabels(
  prRec: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
): { readonly labels: readonly string[]; readonly truncated: boolean } {
  const rawLabels = prRec.labels ?? payload.labels;
  const conn = asRecord(rawLabels);
  if (conn !== null) {
    const pageInfo = asRecord(conn.pageInfo);
    const nodes = Array.isArray(conn.nodes) ? conn.nodes : null;
    const labels = (nodes ?? [])
      .map((item) => {
        const rec = asRecord(item);
        return typeof rec?.name === "string" ? rec.name : "";
      })
      .filter(Boolean);
    return {
      labels,
      truncated: isExplicitTrue(pageInfo?.hasNextPage) || nodes === null,
    };
  }
  if (!Array.isArray(rawLabels)) {
    return { labels: [], truncated: false };
  }
  const labels = rawLabels
    .map((item) => {
      if (typeof item === "string") return item;
      const rec = asRecord(item);
      return rec !== null && "name" in rec ? String(rec.name ?? "") : "";
    })
    .filter(Boolean);
  return { labels, truncated: false };
}

function extractThreads(
  prRec: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
): {
  readonly unresolvedThreads: ReviewThreadIR[];
  readonly truncated: boolean;
} {
  const conn = asRecord(prRec.reviewThreads);
  if (conn !== null) {
    const pageInfo = asRecord(conn.pageInfo);
    const nodes = Array.isArray(conn.nodes) ? conn.nodes : null;
    const totalCount =
      typeof conn.totalCount === "number" && Number.isFinite(conn.totalCount)
        ? conn.totalCount
        : null;
    const countMismatch =
      totalCount !== null && nodes !== null && totalCount > nodes.length;
    return {
      unresolvedThreads: toUnresolvedThreadList(nodes ?? []),
      truncated:
        isExplicitTrue(pageInfo?.hasNextPage) ||
        nodes === null ||
        countMismatch,
    };
  }
  const rawThreads = prRec.unresolvedThreads ?? payload.unresolvedThreads;
  return {
    unresolvedThreads: Array.isArray(rawThreads)
      ? toUnresolvedThreadList(rawThreads)
      : [],
    truncated: false,
  };
}

function deriveMergeable(
  rawMergeable: unknown,
  mergeStateStatus: string,
): MergeableState {
  if (
    rawMergeable !== undefined &&
    rawMergeable !== null &&
    String(rawMergeable).trim() !== ""
  ) {
    return toMergeableState(rawMergeable);
  }
  if (mergeStateStatus === "DIRTY") return "CONFLICTING";
  if (
    READY_MERGE_STATE_STATUSES.has(mergeStateStatus) ||
    mergeStateStatus === "BLOCKED" ||
    mergeStateStatus === "BEHIND"
  ) {
    return "MERGEABLE";
  }
  return "UNKNOWN";
}

function isForkPullRequest(
  prRec: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  if (
    isExplicitTrue(prRec.isCrossRepository) ||
    isExplicitTrue(payload.isFork)
  ) {
    return true;
  }
  const baseRepo = asRecord(prRec.baseRepository);
  const headRepo = asRecord(prRec.headRepository);
  const baseName =
    typeof baseRepo?.nameWithOwner === "string"
      ? baseRepo.nameWithOwner.trim().toLowerCase()
      : "";
  if (baseName === "") return false;
  const headName =
    typeof headRepo?.nameWithOwner === "string"
      ? headRepo.nameWithOwner.trim().toLowerCase()
      : "";
  return headName === "" || headName !== baseName;
}

function validateHeadBinding(
  isGraphQlPayload: boolean,
  missingPullRequest: boolean,
  normalizedHeadSha: string,
  headRefOid: string,
  reasons: string[],
): boolean {
  if (missingPullRequest) {
    reasons.push("Pull request GraphQL payload is missing");
    return true;
  }
  let hasMismatch = false;
  if (isGraphQlPayload && !SHA_PATTERN.test(normalizedHeadSha)) {
    reasons.push("Expected 40-hex headSha is missing or invalid");
    hasMismatch = true;
  }
  const oidMismatch =
    headRefOid !== "" &&
    SHA_PATTERN.test(normalizedHeadSha) &&
    headRefOid.toLowerCase() !== normalizedHeadSha.toLowerCase();
  if ((isGraphQlPayload && headRefOid === "") || oidMismatch) {
    reasons.push("Pull request headRefOid does not match expected headSha");
    hasMismatch = true;
  }
  return hasMismatch;
}

export function buildPrEvaluationContext(
  payload: Readonly<Record<string, unknown>>,
): ParsedEvalContext {
  const isGraphQlPayload = Object.hasOwn(payload, "pullRequest");
  const rawPullRequest = isGraphQlPayload ? payload.pullRequest : payload.pr;
  const prRec = asRecord(rawPullRequest) ?? {};
  const missingPullRequest =
    isGraphQlPayload && asRecord(payload.pullRequest) === null;

  const rawState = String(prRec.state ?? payload.state ?? "OPEN").toUpperCase();
  const state: PrSnapshotIR["state"] =
    rawState === "CLOSED" || rawState === "MERGED" ? rawState : "OPEN";
  const mergeStateStatus = String(
    prRec.mergeStateStatus ?? payload.mergeStateStatus ?? "",
  )
    .trim()
    .toUpperCase();
  const explicitHeadSha = String(payload.headSha ?? "").trim();
  const normalizedHeadSha =
    explicitHeadSha || String(prRec.headSha ?? prRec.headRefOid ?? "").trim();
  const headRefOid = String(prRec.headRefOid ?? "").trim();

  const extraBlockingReasons: string[] = [];
  const headBindingFailed = validateHeadBinding(
    isGraphQlPayload,
    missingPullRequest,
    normalizedHeadSha,
    headRefOid,
    extraBlockingReasons,
  );
  let hasStructuralBlock = headBindingFailed;
  if (isForkPullRequest(prRec, payload)) {
    extraBlockingReasons.push("Pull request originates from a fork repository");
    hasStructuralBlock = true;
  }
  const labelInfo = extractLabels(prRec, payload);
  if (labelInfo.truncated) {
    extraBlockingReasons.push("Pull request labels response was truncated");
    hasStructuralBlock = true;
  }
  const threadInfo = extractThreads(prRec, payload);
  if (threadInfo.truncated) {
    extraBlockingReasons.push(
      "Pull request reviewThreads response was truncated",
    );
    hasStructuralBlock = true;
  }

  const mergeQueue = asRecord(prRec.mergeQueue);
  const mergeQueueEnabled =
    (mergeQueue !== null &&
      typeof mergeQueue.id === "string" &&
      mergeQueue.id.length > 0) ||
    Boolean(payload.mergeQueueEnabled);

  return {
    snapshot: {
      number: Number(prRec.number ?? payload.prNumber ?? 0),
      headSha: normalizedHeadSha,
      baseRef: String(prRec.baseRef ?? payload.baseRef ?? "main"),
      state,
      isDraft: Boolean(prRec.isDraft ?? payload.isDraft),
      mergeable: deriveMergeable(
        prRec.mergeable ?? payload.mergeable,
        mergeStateStatus,
      ),
      reviewDecision: toReviewDecision(
        prRec.reviewDecision ?? payload.reviewDecision,
      ),
      checks: extractCheckRuns(prRec, payload),
      unresolvedThreads: threadInfo.unresolvedThreads,
      hadPreviousPassingCi: Boolean(
        prRec.hadPreviousPassingCi ?? payload.hadPreviousPassingCi,
      ),
      ownerGatePending: Boolean(
        prRec.ownerGatePending ?? payload.ownerGatePending,
      ),
    },
    labels: labelInfo.labels,
    pullRequestId: String(
      prRec.nodeId ?? prRec.id ?? payload.pullRequestId ?? "",
    ).trim(),
    normalizedHeadSha,
    mergeStateStatus,
    autoMergeEnabledOnPr: Boolean(
      prRec.autoMergeRequest ?? payload.autoMergeRequest,
    ),
    inMergeQueue:
      isExplicitTrue(prRec.isInMergeQueue) ||
      Boolean(prRec.mergeQueueEntry ?? payload.mergeQueueEntry),
    mergeQueueEnabled,
    extraBlockingReasons,
    hasStructuralBlock,
    headBindingFailed,
  };
}
