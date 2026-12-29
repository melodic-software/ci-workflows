import type {
  OwnerLabelRemovalInput,
  OwnerReleaseCommentInput,
  OwnerReleasePolicyConfig,
  OwnerReleaseReviewInput,
  OwnerReleaseVerification,
  OwnerReleaseVerificationInput,
} from "./types.ts";

export const DEFAULT_OWNER_RELEASE_COMMAND = "/release-hold";
const MIN_OWNER_RELEASE_SHA_PREFIX_LEN = 7;

const SHA40_RE = /^[0-9a-f]{40}$/u;
const OWNER_RELEASE_MARKER_RE = /^<!--\s*owner-risk-release\s+sha=([0-9a-f]{40})\s*-->$/iu;
const LEADING_BLANK_LINES_RE = /^\s*\n/u;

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function formatOwnerReleaseReceiptComment(headSha: string): string {
  const normalized = headSha.trim().toLowerCase();
  if (!SHA40_RE.test(normalized)) {
    throw new Error("headSha must be a 40-hex commit SHA");
  }
  return `<!-- owner-risk-release sha=${normalized} -->`;
}

export function parseOwnerReleaseCommand(
  body: string,
  commandPrefix: string = DEFAULT_OWNER_RELEASE_COMMAND,
): {
  readonly source: "owner-release-command" | "owner-release-marker";
  readonly shaToken: string;
} | null {
  const trimmedBody = body.trimEnd().replace(LEADING_BLANK_LINES_RE, "");
  if (trimmedBody === "") return null;

  const trimmedCommand = commandPrefix.trim();
  if (trimmedCommand !== "") {
    const commandRe = new RegExp(
      `^${escapeRegExp(trimmedCommand)}\\s+([0-9a-f]{${MIN_OWNER_RELEASE_SHA_PREFIX_LEN},40})$`,
      "iu",
    );
    const [firstLine = ""] = trimmedBody.split(/\r?\n/u, 1);
    const cmdMatch = commandRe.exec(firstLine.trimEnd());
    if (cmdMatch?.[1]) {
      return Object.freeze({
        source: "owner-release-command",
        shaToken: cmdMatch[1].toLowerCase(),
      });
    }
  }

  const markerMatch = OWNER_RELEASE_MARKER_RE.exec(trimmedBody);
  if (markerMatch?.[1]) {
    return Object.freeze({
      source: "owner-release-marker",
      shaToken: markerMatch[1].toLowerCase(),
    });
  }
  return null;
}

function matchesExpectedHeadSha(
  shaToken: string,
  expectedHeadSha: string,
  requireExactHeadSha: boolean,
): boolean {
  const token = shaToken.trim().toLowerCase();
  if (requireExactHeadSha) {
    return token === expectedHeadSha;
  }
  return (
    token.length >= MIN_OWNER_RELEASE_SHA_PREFIX_LEN &&
    token.length <= 40 &&
    expectedHeadSha.startsWith(token)
  );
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

function isUneditedComment(comment: OwnerReleaseCommentInput): boolean {
  if (!comment.createdAt || !comment.updatedAt) return false;
  const createdMs = Date.parse(comment.createdAt);
  const updatedMs = Date.parse(comment.updatedAt);
  return Number.isFinite(createdMs) && Number.isFinite(updatedMs) && createdMs === updatedMs;
}

function verifySingleReleaseComment(params: {
  readonly comment: OwnerReleaseCommentInput;
  readonly expectedHeadSha: string;
  readonly trustedIds: ReadonlySet<number>;
  readonly trustedLogins: ReadonlySet<string>;
  readonly holdCreatedAt?: string | undefined;
  readonly commandPrefix: string;
  readonly requireExactForCommand: boolean;
}): OwnerReleaseVerification | null {
  const { comment } = params;
  if (comment.performedViaGithubApp) return null;
  if (!isTrustedOwner(comment, params.trustedIds, params.trustedLogins)) return null;
  if (!isUneditedComment(comment)) return null;
  if (!isAfterHoldTimestamp(comment.createdAt, params.holdCreatedAt, true)) return null;
  const parsed = parseOwnerReleaseCommand(comment.body, params.commandPrefix);
  if (!parsed) return null;
  const exactRequired = parsed.source === "owner-release-marker" || params.requireExactForCommand;
  if (!matchesExpectedHeadSha(parsed.shaToken, params.expectedHeadSha, exactRequired)) return null;
  const actor = comment.authorLogin || String(comment.authorId ?? "owner");
  return Object.freeze({
    valid: true,
    source: parsed.source,
    actorLogin: actor,
    matchedSha: params.expectedHeadSha,
    reason: `hold released by owner (${actor}) for ${params.expectedHeadSha.slice(0, 7)} via ${parsed.source}`,
  });
}

function checkReleaseComment(params: {
  readonly comments: readonly OwnerReleaseCommentInput[];
  readonly expectedHeadSha: string;
  readonly trustedIds: ReadonlySet<number>;
  readonly trustedLogins: ReadonlySet<string>;
  readonly holdCreatedAt?: string | undefined;
  readonly policy: OwnerReleasePolicyConfig;
}): OwnerReleaseVerification | null {
  const commandPrefix = params.policy.allowOwnerReleaseCommand ?? DEFAULT_OWNER_RELEASE_COMMAND;
  const requireExactForCommand = params.policy.requireExactHeadSha ?? true;

  for (let i = params.comments.length - 1; i >= 0; i -= 1) {
    const comment = params.comments[i];
    if (!comment) continue;
    const verified = verifySingleReleaseComment({
      comment,
      expectedHeadSha: params.expectedHeadSha,
      trustedIds: params.trustedIds,
      trustedLogins: params.trustedLogins,
      holdCreatedAt: params.holdCreatedAt,
      commandPrefix,
      requireExactForCommand,
    });
    if (verified) return verified;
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

  const policy = input.policy ?? {};
  if (policy.allowOwnerReviewApproval ?? true) {
    const approved = checkApprovedReview({
      reviews: input.reviews ?? [],
      expectedHeadSha,
      trustedIds,
      trustedLogins,
      holdCreatedAt: input.holdCreatedAt,
    });
    if (approved) return approved;
  }

  const fromLabel = checkLabelRemoval({
    removal: input.labelRemoval,
    expectedHeadSha,
    trustedIds,
    trustedLogins,
    holdCreatedAt: input.holdCreatedAt,
  });
  if (fromLabel) return fromLabel;

  const fromComment = checkReleaseComment({
    comments: input.comments ?? [],
    expectedHeadSha,
    trustedIds,
    trustedLogins,
    holdCreatedAt: input.holdCreatedAt,
    policy,
  });
  if (fromComment) return fromComment;

  return Object.freeze({
    valid: false,
    reason: `no valid SHA-bound owner release receipt found for ${expectedHeadSha.slice(0, 7)}`,
  });
}
