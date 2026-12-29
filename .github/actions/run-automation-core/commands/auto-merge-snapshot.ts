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

export const READY_MERGE_STATE_STATUSES = new Set(["CLEAN", "UNSTABLE", "HAS_HOOKS"]);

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

export function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

export function readRecords<T>(
  raw: unknown,
  read: (record: Readonly<Record<string, unknown>>) => T | undefined,
): T[] {
  if (!Array.isArray(raw)) return [];
  const results: T[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const result = record === null ? undefined : read(record);
    if (result !== undefined) results.push(result);
  }
  return results;
}

export function isExplicitTrue(value: unknown): boolean {
  return typeof value === "boolean" && value;
}

export function toCheckState(raw: unknown): CheckState {
  const s = String(raw ?? "").toUpperCase();
  if (s === "SUCCESS" || s === "SKIPPED" || s === "NEUTRAL" || s === "PENDING") {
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
  if (s === "APPROVED" || s === "REVIEW_REQUIRED" || s === "CHANGES_REQUESTED") {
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
    const countMismatch = totalCount !== null && nodes !== null && totalCount > nodes.length;
    return {
      unresolvedThreads: toUnresolvedThreadList(nodes ?? []),
      truncated: isExplicitTrue(pageInfo?.hasNextPage) || nodes === null || countMismatch,
    };
  }
  const rawThreads = prRec.unresolvedThreads ?? payload.unresolvedThreads;
  return {
    unresolvedThreads: Array.isArray(rawThreads) ? toUnresolvedThreadList(rawThreads) : [],
    truncated: false,
  };
}

function deriveMergeable(rawMergeable: unknown, mergeStateStatus: string): MergeableState {
  if (rawMergeable !== undefined && rawMergeable !== null && String(rawMergeable).trim() !== "") {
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
  if (isExplicitTrue(prRec.isCrossRepository) || isExplicitTrue(payload.isFork)) {
    return true;
  }
  const baseRepo = asRecord(prRec.baseRepository);
  const headRepo = asRecord(prRec.headRepository);
  const baseName =
    typeof baseRepo?.nameWithOwner === "string" ? baseRepo.nameWithOwner.trim().toLowerCase() : "";
  if (baseName === "") return false;
  const headName =
    typeof headRepo?.nameWithOwner === "string" ? headRepo.nameWithOwner.trim().toLowerCase() : "";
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

function findStructuralBlocks(facts: {
  readonly isFork: boolean;
  readonly labelsTruncated: boolean;
  readonly threadsTruncated: boolean;
}): string[] {
  const reasons: string[] = [];
  if (facts.isFork) reasons.push("Pull request originates from a fork repository");
  if (facts.labelsTruncated) reasons.push("Pull request labels response was truncated");
  if (facts.threadsTruncated) reasons.push("Pull request reviewThreads response was truncated");
  return reasons;
}

function hasMergeQueue(
  prRec: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  const id = asRecord(prRec.mergeQueue)?.id;
  return (typeof id === "string" && id.length > 0) || Boolean(payload.mergeQueueEnabled);
}

function toPullRequestState(raw: unknown): PrSnapshotIR["state"] {
  const state = String(raw).toUpperCase();
  return state === "CLOSED" || state === "MERGED" ? state : "OPEN";
}

export function buildPrEvaluationContext(
  payload: Readonly<Record<string, unknown>>,
): ParsedEvalContext {
  const isGraphQlPayload = Object.hasOwn(payload, "pullRequest");
  const pullRequest = asRecord(isGraphQlPayload ? payload.pullRequest : payload.pr);
  const prRec = pullRequest ?? {};
  const read = (name: string): unknown => prRec[name] ?? payload[name];

  const mergeStateStatus = String(read("mergeStateStatus") ?? "")
    .trim()
    .toUpperCase();
  const explicitHeadSha = String(payload.headSha ?? "").trim();
  const normalizedHeadSha =
    explicitHeadSha || String(prRec.headSha ?? prRec.headRefOid ?? "").trim();

  const extraBlockingReasons: string[] = [];
  const headBindingFailed = validateHeadBinding(
    isGraphQlPayload,
    isGraphQlPayload && pullRequest === null,
    normalizedHeadSha,
    String(prRec.headRefOid ?? "").trim(),
    extraBlockingReasons,
  );
  const labelSummary = extractLabels(prRec, payload);
  const threadSummary = extractThreads(prRec, payload);
  const structuralBlocks = findStructuralBlocks({
    isFork: isForkPullRequest(prRec, payload),
    labelsTruncated: labelSummary.truncated,
    threadsTruncated: threadSummary.truncated,
  });
  extraBlockingReasons.push(...structuralBlocks);

  return {
    snapshot: {
      number: Number(prRec.number ?? payload.prNumber ?? 0),
      headSha: normalizedHeadSha,
      baseRef: String(read("baseRef") ?? "main"),
      state: toPullRequestState(read("state") ?? "OPEN"),
      isDraft: Boolean(read("isDraft")),
      mergeable: deriveMergeable(read("mergeable"), mergeStateStatus),
      reviewDecision: toReviewDecision(read("reviewDecision")),
      checks: extractCheckRuns(prRec, payload),
      unresolvedThreads: threadSummary.unresolvedThreads,
      hadPreviousPassingCi: Boolean(read("hadPreviousPassingCi")),
      ownerGatePending: Boolean(read("ownerGatePending")),
    },
    labels: labelSummary.labels,
    pullRequestId: String(prRec.nodeId ?? prRec.id ?? payload.pullRequestId ?? "").trim(),
    normalizedHeadSha,
    mergeStateStatus,
    autoMergeEnabledOnPr: Boolean(read("autoMergeRequest")),
    inMergeQueue: isExplicitTrue(prRec.isInMergeQueue) || Boolean(read("mergeQueueEntry")),
    mergeQueueEnabled: hasMergeQueue(prRec, payload),
    extraBlockingReasons,
    hasStructuralBlock: headBindingFailed || structuralBlocks.length > 0,
    headBindingFailed,
  };
}
