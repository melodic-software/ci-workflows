import type {
  OwnerLabelRemovalInput,
  OwnerReleaseReviewInput,
  OwnerReleaseVerification,
  OwnerReleaseVerificationInput,
} from "./types.ts";

const SHA40_RE = /^[0-9a-f]{40}$/u;

function normalizeLogin(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function isTrustedOwner(
  actor: { readonly authorId?: number | undefined; readonly authorLogin?: string | undefined },
  trustedIds: ReadonlySet<number>,
  trustedLogins: ReadonlySet<string>,
): boolean {
  if (typeof actor.authorId === "number" && trustedIds.has(actor.authorId)) {
    return true;
  }
  const login = normalizeLogin(actor.authorLogin);
  return login !== "" && trustedLogins.has(login);
}

function isAfterHoldTimestamp(
  timestamp: string | undefined,
  holdCreatedAt: string | undefined,
  requireHoldTimestamp: boolean,
): boolean {
  if (holdCreatedAt === undefined || holdCreatedAt.trim() === "") {
    return !requireHoldTimestamp;
  }
  const holdMs = Date.parse(holdCreatedAt);
  if (!Number.isFinite(holdMs)) return false;
  if (!timestamp) return false;
  const eventMs = Date.parse(timestamp);
  return Number.isFinite(eventMs) && eventMs >= holdMs;
}

const DECISIVE_REVIEW_STATES: ReadonlySet<string> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
]);

function reviewOwnerKey(review: OwnerReleaseReviewInput): string {
  if (typeof review.authorId === "number") return `id:${review.authorId}`;
  return `login:${normalizeLogin(review.authorLogin)}`;
}

function collectLatestOwnerReviews(params: {
  readonly reviews: readonly OwnerReleaseReviewInput[];
  readonly expectedHeadSha: string;
  readonly trustedIds: ReadonlySet<number>;
  readonly trustedLogins: ReadonlySet<string>;
}): readonly OwnerReleaseReviewInput[] {
  const latestByOwner = new Map<string, OwnerReleaseReviewInput>();
  for (const review of params.reviews) {
    if (!review) continue;
    const state = String(review.state ?? "").toUpperCase();
    const commitId = String(review.commitId ?? "")
      .trim()
      .toLowerCase();
    if (
      !DECISIVE_REVIEW_STATES.has(state) ||
      commitId !== params.expectedHeadSha ||
      !isTrustedOwner(review, params.trustedIds, params.trustedLogins)
    ) {
      continue;
    }
    latestByOwner.set(reviewOwnerKey(review), review);
  }
  return [...latestByOwner.values()].reverse();
}

function checkApprovedReview(params: {
  readonly reviews: readonly OwnerReleaseReviewInput[];
  readonly expectedHeadSha: string;
  readonly trustedIds: ReadonlySet<number>;
  readonly trustedLogins: ReadonlySet<string>;
  readonly holdCreatedAt?: string | undefined;
}): OwnerReleaseVerification | null {
  for (const review of collectLatestOwnerReviews(params)) {
    if (String(review.state ?? "").toUpperCase() !== "APPROVED") continue;
    if (!isAfterHoldTimestamp(review.submittedAt, params.holdCreatedAt, false)) continue;
    const actor = review.authorLogin || String(review.authorId ?? "owner");
    const reviewCommitId = String(review.commitId ?? "")
      .trim()
      .toLowerCase();
    return Object.freeze({
      valid: true,
      source: "owner-review-approval",
      actorLogin: actor,
      matchedSha: reviewCommitId,
      reason: `hold released by owner (${actor}) via APPROVED review on ${reviewCommitId.slice(0, 7)}`,
    });
  }
  return null;
}

function checkLabelRemoval(params: {
  readonly removal: OwnerLabelRemovalInput | undefined;
  readonly expectedHeadSha: string;
  readonly trustedIds: ReadonlySet<number>;
  readonly trustedLogins: ReadonlySet<string>;
  readonly holdCreatedAt?: string | undefined;
}): OwnerReleaseVerification | null {
  const { removal, expectedHeadSha } = params;
  if (!removal || removal.performedViaGithubApp) return null;
  if (removal.heldSha.trim().toLowerCase() !== expectedHeadSha) return null;
  if (!isTrustedOwner(removal, params.trustedIds, params.trustedLogins)) return null;
  if (!isAfterHoldTimestamp(removal.removedAt, params.holdCreatedAt, true)) return null;
  const actor = removal.authorLogin || String(removal.authorId ?? "owner");
  return Object.freeze({
    valid: true,
    source: "owner-label-removal",
    actorLogin: actor,
    matchedSha: expectedHeadSha,
    reason: `hold released by owner (${actor}) for ${expectedHeadSha.slice(0, 7)} by removing needs-human`,
  });
}

export function verifyOwnerReleaseReceipt(
  input: OwnerReleaseVerificationInput,
): OwnerReleaseVerification {
  const expectedHeadSha =
    typeof input.expectedHeadSha === "string" ? input.expectedHeadSha.trim().toLowerCase() : "";
  if (!SHA40_RE.test(expectedHeadSha)) {
    return Object.freeze({
      valid: false,
      reason: "expectedHeadSha must be a valid 40-hex commit SHA",
    });
  }

  const trustedIds = new Set(input.trustedOwnerIds ?? []);
  const trustedLogins = new Set(
    (input.trustedOwnerLogins ?? []).map((login) => normalizeLogin(login)).filter(Boolean),
  );
  if (trustedIds.size === 0 && trustedLogins.size === 0) {
    return Object.freeze({
      valid: false,
      reason: "no trusted owner identities configured; refusing release fail-closed",
    });
  }

  const approved = checkApprovedReview({
    reviews: input.reviews ?? [],
    expectedHeadSha,
    trustedIds,
    trustedLogins,
    holdCreatedAt: input.holdCreatedAt,
  });
  if (approved) return approved;

  const fromLabel = checkLabelRemoval({
    removal: input.labelRemoval,
    expectedHeadSha,
    trustedIds,
    trustedLogins,
    holdCreatedAt: input.holdCreatedAt,
  });
  if (fromLabel) return fromLabel;

  return Object.freeze({
    valid: false,
    reason: `no valid SHA-bound owner release receipt found for ${expectedHeadSha.slice(0, 7)}`,
  });
}
