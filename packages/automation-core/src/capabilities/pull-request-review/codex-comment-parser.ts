/**
 * Pure fail-closed parser for `chatgpt-codex-connector[bot]` PR issue comments
 * carrying `<!-- codex-review-state:v1 {...} -->` markers.
 * Zero Node builtins, zero I/O, zero hardcoded numeric GitHub user IDs.
 */

import { CODEX_BOT_USER_LOGIN } from "#shared/kernel/index.ts";

export const DEFAULT_CODEX_BOT_LOGIN = CODEX_BOT_USER_LOGIN;

const CODEX_STATE_TAG = "codex-review-state:v1";
const CODEX_REVIEW_SUMMARY_START_REGEX =
  /^<!--\s*codex-pull-request-review-summary\s*-->\s*<!--\s*codex-review-state:v1\s[\s\S]*?-->/u;
const CODEX_REVIEW_LANES = ["code-review", "security-review"] as const;
const CODEX_CODE_REVIEW_ROW_REGEX =
  /^\| \S+ \*\*Code Review\*\* \| \S+ \*\*(\w+)\*\*(?: since)? <relative-time datetime="([^"]+)">/mu;
const CODEX_SECURITY_REVIEW_ROW_REGEX =
  /^\| \S+ \*\*Security Review\*\* \| \S+ \*\*(\w+)\*\*(?: since)? <relative-time datetime="([^"]+)">/mu;
const CODEX_CLEAN_SECURITY_RECEIPT_REGEX =
  /^<!--\s*codex-review-receipt:v1\s*-->\s*#+ [^\n\w]*Codex Security Review[^\S\n]*\n\s*Security review completed\. No security issues were found in this pull request\.\s+\*\*Reviewed commit:\*\*\s*`([0-9a-f]{7,40})`/u;
const HEX_40_REGEX = /^[0-9a-f]{40}$/iu;

export interface CodexCommentAuthor {
  readonly id?: unknown;
  readonly login?: unknown;
  readonly type?: unknown;
}

export interface CodexCommentInput {
  readonly id?: number | string | undefined;
  readonly user?: CodexCommentAuthor | null | undefined;
  readonly body?: string | null | undefined;
  readonly created_at?: string | undefined;
  readonly updated_at?: string | undefined;
}

export interface CodexStageReviewState {
  readonly commit_sha: string | null;
  readonly has_any_findings: boolean | null;
  readonly has_unresolved_findings: boolean | null;
  readonly status: string | null;
}

export interface CodexReviewState {
  readonly code_review: CodexStageReviewState | null;
  readonly security_review: CodexStageReviewState | null;
}

export interface CodexBodyParseResult {
  readonly found: boolean;
  readonly state: CodexReviewState | null;
  readonly error: string;
}

export type CodexReviewLane = "code-review" | "security-review";

export interface CodexStateExtractionResult {
  readonly ok: boolean;
  readonly state: CodexReviewState | null;
  readonly reason: string;
  readonly commentId: number | string | null;
  /** The reviews in this state that aren't known to be newer than the latest base change. */
  readonly outdated?: readonly CodexReviewLane[] | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strictly verify that a PR comment author matches the trusted Codex App bot ID and login.
 */
export function isTrustedCodexCommentAuthor(
  user: CodexCommentAuthor | null | undefined,
  expectedBotUserId: number | undefined,
  expectedBotLogin: string = DEFAULT_CODEX_BOT_LOGIN,
): boolean {
  if (
    typeof expectedBotUserId !== "number" ||
    !Number.isSafeInteger(expectedBotUserId) ||
    expectedBotUserId <= 0
  ) {
    return false;
  }
  if (!user || typeof user !== "object") return false;
  if (user.id !== expectedBotUserId) return false;
  if (typeof user.login !== "string" || user.login !== expectedBotLogin) {
    return false;
  }
  if (user.type !== undefined && user.type !== "" && user.type !== "Bot") {
    return false;
  }
  return true;
}

function parseStageReviewState(
  raw: unknown,
):
  | { readonly ok: true; readonly value: CodexStageReviewState | null }
  | { readonly ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (!isPlainObject(raw)) return { ok: false };
  const commitSha = raw.commit_sha;
  const hasAny = raw.has_any_findings;
  const hasUnresolved = raw.has_unresolved_findings;
  const status = raw.status;

  if (
    commitSha !== null &&
    (typeof commitSha !== "string" || !HEX_40_REGEX.test(commitSha))
  ) {
    return { ok: false };
  }
  if (hasAny !== null && hasAny !== undefined && typeof hasAny !== "boolean") {
    return { ok: false };
  }
  if (hasUnresolved !== null && typeof hasUnresolved !== "boolean") {
    return { ok: false };
  }
  if (status !== null && typeof status !== "string") {
    return { ok: false };
  }

  return {
    ok: true,
    value: Object.freeze({
      commit_sha: commitSha === null ? null : commitSha.toLowerCase(),
      has_any_findings: hasAny === undefined ? null : hasAny,
      has_unresolved_findings: hasUnresolved,
      status,
    }),
  };
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch !== undefined && /\s/u.test(ch);
}

function extractCodexStateBlocks(
  body: string,
): readonly { readonly raw: string; readonly payload: string }[] {
  const blocks: { readonly raw: string; readonly payload: string }[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf("<!--", cursor);
    if (start < 0) break;
    let pos = start + 4;
    while (pos < body.length && isWhitespaceChar(body[pos])) {
      pos += 1;
    }
    if (!body.startsWith(CODEX_STATE_TAG, pos)) {
      cursor = pos;
      continue;
    }
    pos += CODEX_STATE_TAG.length;
    if (!isWhitespaceChar(body[pos])) {
      cursor = pos;
      continue;
    }
    const payloadStart = pos + 1;
    const closeIdx = body.indexOf("-->", payloadStart);
    if (closeIdx < 0) break;
    blocks.push({
      raw: body.slice(start, closeIdx + 3),
      payload: body.slice(payloadStart, closeIdx),
    });
    cursor = closeIdx + 3;
  }
  return blocks;
}

/**
 * Parse the latest `<!-- codex-review-state:v1 {...} -->` JSON block in a comment body.
 */
export function parseCodexReviewStateFromBody(
  body: unknown,
): CodexBodyParseResult {
  if (typeof body !== "string" || body === "") {
    return Object.freeze({ found: false, state: null, error: "" });
  }
  const blocks = extractCodexStateBlocks(body);
  if (blocks.length === 0) {
    return Object.freeze({ found: false, state: null, error: "" });
  }
  const latestRaw = blocks[blocks.length - 1]?.payload.trim() ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(latestRaw);
  } catch {
    return Object.freeze({
      found: true,
      state: null,
      error: "malformed codex-review-state:v1 JSON",
    });
  }
  if (
    !isPlainObject(parsed) ||
    (!Object.hasOwn(parsed, "code_review") &&
      !Object.hasOwn(parsed, "security_review"))
  ) {
    return Object.freeze({
      found: true,
      state: null,
      error: "codex-review-state:v1 missing review sections",
    });
  }
  const code = parseStageReviewState(parsed.code_review);
  const sec = parseStageReviewState(parsed.security_review);
  if (!code.ok || !sec.ok) {
    return Object.freeze({
      found: true,
      state: null,
      error: "codex-review-state:v1 has invalid field types",
    });
  }
  return Object.freeze({
    found: true,
    state: Object.freeze({
      code_review: code.value,
      security_review: sec.value,
    }),
    error: "",
  });
}

function commentTimestampMs(comment: CodexCommentInput): number | null {
  const raw = comment.updated_at ?? comment.created_at;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function isTimeAfterBaseChange(
  timeMs: number | null,
  baseChangedAt: string | null | undefined,
): boolean {
  if (baseChangedAt === undefined || baseChangedAt === "") return true;
  const changedMs = baseChangedAt === null ? NaN : Date.parse(baseChangedAt);
  return (timeMs ?? NaN) > changedMs;
}

/**
 * Whether a comment is newer than the pull request's latest base change.
 * `baseChangedAt` is empty or undefined when there is nothing to compare with, and null when
 * the latest change could not be read, so no comment counts as newer.
 */
export function isAfterBaseChange(
  comment: CodexCommentInput,
  baseChangedAt: string | null | undefined,
): boolean {
  return isTimeAfterBaseChange(commentTimestampMs(comment), baseChangedAt);
}

/**
 * Like `isAfterBaseChange` for one review. Both reviews share the summary comment and its
 * time, so this reads the review's own row, which must show the same status as the state.
 */
function isReviewAfterBaseChange(
  body: string,
  state: CodexReviewState | null,
  lane: CodexReviewLane,
  baseChangedAt: string | null | undefined,
): boolean {
  const [review, row] =
    lane === "code-review"
      ? [state?.code_review, CODEX_CODE_REVIEW_ROW_REGEX.exec(body)]
      : [state?.security_review, CODEX_SECURITY_REVIEW_ROW_REGEX.exec(body)];
  const isOwnRow =
    CODEX_REVIEW_SUMMARY_START_REGEX.test(body) &&
    row?.[1]?.toLowerCase() === review?.status;
  return isTimeAfterBaseChange(
    isOwnRow ? Date.parse(row?.[2] ?? "") : null,
    baseChangedAt,
  );
}

/**
 * Extract the trusted `codex-review-state:v1` states across PR issue comments, newest first, down
 * to the one that opens Codex's first review summary. A review is clean only when all of them are.
 * Strictly ignores comments authored by untrusted accounts and fails closed on malformed markers
 * and on a missing review summary.
 */
export function extractCodexReviewStates(params: {
  readonly comments: readonly CodexCommentInput[];
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly baseChangedAt?: string | null | undefined;
}): readonly CodexStateExtractionResult[] {
  const expectedBotLogin = params.expectedBotLogin ?? DEFAULT_CODEX_BOT_LOGIN;
  const trusted = (Array.isArray(params.comments) ? params.comments : [])
    .map((comment, index) => ({ comment, index }))
    .filter(({ comment }) =>
      isTrustedCodexCommentAuthor(
        comment?.user,
        params.expectedBotUserId,
        expectedBotLogin,
      ),
    );

  trusted.sort((a, b) => {
    const tsA = commentTimestampMs(a.comment);
    const tsB = commentTimestampMs(b.comment);
    if (tsA !== null && tsB !== null && tsA !== tsB) {
      return tsA - tsB;
    }
    return a.index - b.index;
  });

  const { baseChangedAt } = params;
  const states: CodexStateExtractionResult[] = [];
  let summaryEnd = 0;
  for (const { comment } of trusted.reverse()) {
    const body = String(comment.body ?? "");
    const commentId = comment.id ?? null;
    for (const block of [...extractCodexStateBlocks(body)].reverse()) {
      const { state, error } = parseCodexReviewStateFromBody(block.raw);
      states.push(
        Object.freeze({
          ok: state !== null,
          state,
          reason: error,
          commentId,
          outdated: CODEX_REVIEW_LANES.filter(
            (lane) =>
              !isReviewAfterBaseChange(body, state, lane, baseChangedAt),
          ),
        }),
      );
    }
    if (CODEX_REVIEW_SUMMARY_START_REGEX.test(body)) summaryEnd = states.length;
  }
  if (summaryEnd > 0) return states.slice(0, summaryEnd);
  states.push(
    Object.freeze({
      ok: false,
      state: null,
      reason: "no trusted Codex review summary found",
      commentId: states[0]?.commentId ?? null,
    }),
  );
  return states;
}

function hasMatchingSecurityReceiptBody(
  body: unknown,
  headSha: string,
): boolean {
  if (typeof body !== "string" || body === "") return false;
  const commitMatch = CODEX_CLEAN_SECURITY_RECEIPT_REGEX.exec(body);
  const prefix = commitMatch?.[1]?.toLowerCase() ?? "";
  return prefix.length >= 7 && headSha.startsWith(prefix);
}

/**
 * Verify that a trusted `chatgpt-codex-connector[bot]` comment carries a clean
 * `codex-review-receipt:v1` Codex Security Review receipt matching `headSha`.
 * The comment must open with the whole receipt.
 */
export function hasTrustedCleanCodexSecurityReceipt(params: {
  readonly comments: readonly CodexCommentInput[];
  readonly headSha: string;
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly baseChangedAt?: string | null | undefined;
}): boolean {
  const headSha = String(params.headSha ?? "")
    .trim()
    .toLowerCase();
  if (!HEX_40_REGEX.test(headSha)) return false;

  const expectedBotLogin = params.expectedBotLogin ?? DEFAULT_CODEX_BOT_LOGIN;
  const comments = Array.isArray(params.comments) ? params.comments : [];
  return comments.some(
    (comment) =>
      isTrustedCodexCommentAuthor(
        comment?.user,
        params.expectedBotUserId,
        expectedBotLogin,
      ) &&
      isAfterBaseChange(comment, params.baseChangedAt) &&
      hasMatchingSecurityReceiptBody(comment?.body, headSha),
  );
}
