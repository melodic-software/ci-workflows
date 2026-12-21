import {
  type AutoMergeSnapshot,
  BoundaryParseError,
  type ChangeRef,
  type CheckRunIR,
  type PrSnapshotIR,
  type PullRequestMergeMethod,
  type ReviewThreadIR,
} from "#shared/kernel/index.ts";
import {
  readStickyMarker,
  type StickyMarkerMatch,
} from "#shared/presentation/index.ts";
import { TRUSTED_AUTOMATION_BOT_LOGINS } from "./github-bots.ts";

export interface PullRequestCommentRecord {
  readonly id: string;
  readonly authorLogin: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface StickyVerdictReadResult {
  readonly comment: PullRequestCommentRecord;
  readonly marker: StickyMarkerMatch;
  readonly headSha?: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCheckState(rawState: unknown): CheckRunIR["state"] {
  const upper =
    typeof rawState === "string" ? rawState.trim().toUpperCase() : "";
  switch (upper) {
    case "SUCCESS":
    case "COMPLETED":
      return "SUCCESS";
    case "SKIPPED":
      return "SKIPPED";
    case "NEUTRAL":
      return "NEUTRAL";
    case "PENDING":
    case "QUEUED":
    case "IN_PROGRESS":
    case "EXPECTED":
      return "PENDING";
    default:
      return "FAILURE";
  }
}

function parseChecks(rawChecks: unknown): readonly CheckRunIR[] {
  if (!Array.isArray(rawChecks)) {
    return [];
  }
  const result: CheckRunIR[] = [];
  for (const item of rawChecks) {
    if (!isRecord(item) || typeof item.name !== "string") {
      continue;
    }
    const kind: CheckRunIR["kind"] =
      item.kind === "code-review-gate" ? "code-review-gate" : "check";
    const state = normalizeCheckState(
      item.state ?? item.conclusion ?? item.status,
    );
    const url = typeof item.url === "string" ? item.url : undefined;
    result.push({
      name: item.name,
      kind,
      state,
      ...(url === undefined ? {} : { url }),
    });
  }
  return result;
}

function parseReviewThreads(rawThreads: unknown): readonly ReviewThreadIR[] {
  if (!Array.isArray(rawThreads)) {
    return [];
  }
  const result: ReviewThreadIR[] = [];
  for (const item of rawThreads) {
    if (!isRecord(item) || item.id === undefined) {
      continue;
    }
    const resolved = Boolean(item.resolved ?? item.isResolved);
    const outdated = Boolean(item.outdated ?? item.isOutdated);
    const path = typeof item.path === "string" ? item.path : undefined;
    if (!resolved) {
      result.push({
        id: String(item.id),
        resolved,
        outdated,
        ...(path === undefined ? {} : { path }),
      });
    }
  }
  return result;
}

function normalizePrState(rawState: unknown): PrSnapshotIR["state"] {
  const upper = typeof rawState === "string" ? rawState.toUpperCase() : "OPEN";
  if (upper === "CLOSED" || upper === "MERGED") {
    return upper;
  }
  return "OPEN";
}

function normalizeMergeable(rawMergeable: unknown): PrSnapshotIR["mergeable"] {
  const upper =
    typeof rawMergeable === "string" ? rawMergeable.toUpperCase() : "UNKNOWN";
  if (upper === "MERGEABLE" || upper === "CONFLICTING") {
    return upper;
  }
  return "UNKNOWN";
}

function normalizeReviewDecision(
  rawDecision: unknown,
): PrSnapshotIR["reviewDecision"] {
  const upper =
    typeof rawDecision === "string" ? rawDecision.toUpperCase() : null;
  if (
    upper === "APPROVED" ||
    upper === "REVIEW_REQUIRED" ||
    upper === "CHANGES_REQUESTED"
  ) {
    return upper;
  }
  return null;
}

function normalizeAutoMergeRequest(
  raw: unknown,
): AutoMergeSnapshot | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) return null;
  if (typeof raw.enabled === "boolean" && !raw.enabled) return null;
  const methodRaw =
    typeof raw.mergeMethod === "string"
      ? raw.mergeMethod.trim().toUpperCase()
      : "";
  const mergeMethod: PullRequestMergeMethod | undefined =
    methodRaw === "SQUASH" || methodRaw === "MERGE" || methodRaw === "REBASE"
      ? methodRaw
      : undefined;
  return {
    enabled: true,
    ...(mergeMethod === undefined ? {} : { mergeMethod }),
  };
}

/** Build canonical `ChangeRef` from GitHub repository and pull request coordinates. */
export function toChangeRef(input: {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly url?: string;
}): ChangeRef {
  return {
    provider: "github",
    id: String(input.number),
    url:
      input.url ??
      `https://github.com/${input.owner}/${input.repo}/pull/${input.number}`,
    headSha: input.headSha,
  };
}

/**
 * Parse a raw GitHub PR payload at the hosting boundary into a strictly typed
 * `PrSnapshotIR`, raising `BoundaryParseError` on missing identifiers.
 */
export function parseGitHubPrSnapshot(raw: unknown): PrSnapshotIR {
  if (!isRecord(raw)) {
    throw new BoundaryParseError("Pull request payload must be an object");
  }
  const number = raw.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw new BoundaryParseError(
      "Pull request payload requires positive integer number",
    );
  }
  const headSha =
    typeof raw.headSha === "string"
      ? raw.headSha
      : typeof raw.headRefOid === "string"
        ? raw.headRefOid
        : isRecord(raw.head) && typeof raw.head.sha === "string"
          ? raw.head.sha
          : "";
  if (headSha.trim().length === 0) {
    throw new BoundaryParseError("Pull request payload requires headSha");
  }
  const baseRef =
    typeof raw.baseRef === "string"
      ? raw.baseRef
      : typeof raw.baseRefName === "string"
        ? raw.baseRefName
        : isRecord(raw.base) && typeof raw.base.ref === "string"
          ? raw.base.ref
          : "main";

  const autoMergeRequest = normalizeAutoMergeRequest(raw.autoMergeRequest);
  return {
    number,
    headSha: headSha.trim(),
    baseRef,
    state: normalizePrState(raw.state),
    isDraft: Boolean(raw.isDraft ?? raw.draft),
    mergeable: normalizeMergeable(raw.mergeable),
    reviewDecision: normalizeReviewDecision(
      raw.reviewDecision ?? raw.review_decision,
    ),
    checks: parseChecks(raw.checks),
    unresolvedThreads: parseReviewThreads(
      raw.unresolvedThreads ?? raw.reviewThreads,
    ),
    hadPreviousPassingCi: Boolean(raw.hadPreviousPassingCi),
    ownerGatePending: Boolean(raw.ownerGatePending),
    ...(typeof raw.isInMergeQueue === "boolean"
      ? { isInMergeQueue: raw.isInMergeQueue }
      : {}),
    ...(autoMergeRequest === undefined ? {} : { autoMergeRequest }),
  };
}

/**
 * Locate the newest trusted sticky review verdict comment on a PR using
 * canonical `<!-- automation-review-pull-request -->` markers.
 */
export function findLatestStickyPrVerdictComment(
  comments: readonly PullRequestCommentRecord[],
  trustedAuthors: readonly string[] = TRUSTED_AUTOMATION_BOT_LOGINS,
): StickyVerdictReadResult | undefined {
  const allowed = new Set(trustedAuthors.map((name) => name.toLowerCase()));
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment === undefined) {
      continue;
    }
    if (!allowed.has(comment.authorLogin.toLowerCase())) {
      continue;
    }
    const marker = readStickyMarker(comment.body, "review-pull-request");
    if (marker.found) {
      return {
        comment,
        marker,
        ...(marker.meta.sha === undefined ? {} : { headSha: marker.meta.sha }),
      };
    }
  }
  return undefined;
}
