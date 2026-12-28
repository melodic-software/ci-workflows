import { CODEX_BOT_USER_LOGIN } from "#shared/code-hosting/index.ts";
import { isPlainObject, SHA_PATTERN } from "#shared/kernel/index.ts";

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

type CodexReviewLane = "code-review" | "security-review";

export interface CodexStateExtractionResult {
  readonly ok: boolean;
  readonly state: CodexReviewState | null;
  readonly reason: string;
  readonly commentId: number | string | null;
  readonly outdated?: readonly CodexReviewLane[] | undefined;
}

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
): { readonly ok: true; readonly value: CodexStageReviewState | null } | { readonly ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (!isPlainObject(raw)) return { ok: false };
  const commitSha = raw.commit_sha;
  const hasAny = raw.has_any_findings;
  const hasUnresolved = raw.has_unresolved_findings;
  const status = raw.status;

  if (commitSha !== null && (typeof commitSha !== "string" || !SHA_PATTERN.test(commitSha))) {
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

function extractCodexStatePayloads(body: string): readonly string[] {
  const payloads: string[] = [];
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
    payloads.push(body.slice(payloadStart, closeIdx));
    cursor = closeIdx + 3;
  }
  return payloads;
}

function parseCodexStatePayload(payload: string): CodexBodyParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.trim());
  } catch {
    return Object.freeze({
      found: true,
      state: null,
      error: "malformed codex-review-state:v1 JSON",
    });
  }
  if (
    !isPlainObject(parsed) ||
    (!Object.hasOwn(parsed, "code_review") && !Object.hasOwn(parsed, "security_review"))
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

export function parseCodexReviewStateFromBody(body: unknown): CodexBodyParseResult {
  if (typeof body !== "string" || body === "") {
    return Object.freeze({ found: false, state: null, error: "" });
  }
  const latestPayload = extractCodexStatePayloads(body).at(-1);
  if (latestPayload === undefined) {
    return Object.freeze({ found: false, state: null, error: "" });
  }
  return parseCodexStatePayload(latestPayload);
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
  const changedMs = baseChangedAt === null ? Number.NaN : Date.parse(baseChangedAt);
  return (timeMs ?? Number.NaN) > changedMs;
}

export function isAfterBaseChange(
  comment: CodexCommentInput,
  baseChangedAt: string | null | undefined,
): boolean {
  return isTimeAfterBaseChange(commentTimestampMs(comment), baseChangedAt);
}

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
    CODEX_REVIEW_SUMMARY_START_REGEX.test(body) && row?.[1]?.toLowerCase() === review?.status;
  return isTimeAfterBaseChange(isOwnRow ? Date.parse(row?.[2] ?? "") : null, baseChangedAt);
}

function extractStatesFromComment(
  comment: CodexCommentInput,
  summariesOnly: boolean,
  baseChangedAt: string | null | undefined,
): { readonly isSummary: boolean; readonly entries: readonly CodexStateExtractionResult[] } {
  const body = String(comment.body ?? "");
  const isSummary = CODEX_REVIEW_SUMMARY_START_REGEX.test(body);
  if (summariesOnly && !isSummary) return { isSummary, entries: [] };
  const commentId = comment.id ?? null;
  const payloads = extractCodexStatePayloads(body);
  const ordered = summariesOnly ? payloads.slice(0, 1) : [...payloads].reverse();
  const entries = ordered.map((payload) => {
    const { state, error } = parseCodexStatePayload(payload);
    return Object.freeze({
      ok: state !== null,
      state,
      reason: error,
      commentId,
      outdated: CODEX_REVIEW_LANES.filter(
        (lane) => !isReviewAfterBaseChange(body, state, lane, baseChangedAt),
      ),
    });
  });
  return { isSummary, entries };
}

interface CodexReviewSource {
  readonly comments: readonly CodexCommentInput[];
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly baseChangedAt?: string | null | undefined;
}

function trustedCodexComments(params: CodexReviewSource) {
  const expectedBotLogin = params.expectedBotLogin ?? DEFAULT_CODEX_BOT_LOGIN;
  const comments: readonly CodexCommentInput[] = Array.isArray(params.comments)
    ? params.comments
    : [];
  const trusted = comments
    .map((comment, index) => ({ comment, index }))
    .filter(({ comment }) =>
      isTrustedCodexCommentAuthor(comment?.user, params.expectedBotUserId, expectedBotLogin),
    );

  trusted.sort((a, b) => {
    const tsA = commentTimestampMs(a.comment);
    const tsB = commentTimestampMs(b.comment);
    return tsA !== null && tsB !== null && tsA !== tsB ? tsA - tsB : a.index - b.index;
  });

  return trusted.reverse();
}

export function extractCodexAdvisoryStates(params: CodexReviewSource) {
  return trustedCodexComments(params).flatMap(({ comment }) => {
    const { isSummary, entries } = extractStatesFromComment(comment, true, params.baseChangedAt);
    if (!isSummary && !isAfterBaseChange(comment, params.baseChangedAt)) return [];
    const summary = entries[0];
    const { state } = summary ?? parseCodexReviewStateFromBody(comment.body);
    return state ? [{ isSummary, state, outdated: summary?.outdated }] : [];
  });
}

export function extractCodexReviewStates(
  params: CodexReviewSource & { readonly summariesOnly?: boolean },
): readonly CodexStateExtractionResult[] {
  const states: CodexStateExtractionResult[] = [];
  let summaryEnd = 0;
  for (const { comment } of trustedCodexComments(params)) {
    const { isSummary, entries } = extractStatesFromComment(
      comment,
      Boolean(params.summariesOnly),
      params.baseChangedAt,
    );
    states.push(...entries);
    if (isSummary) summaryEnd = states.length;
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

function hasMatchingSecurityReceiptBody(body: unknown, headSha: string): boolean {
  if (typeof body !== "string" || body === "") return false;
  const commitMatch = CODEX_CLEAN_SECURITY_RECEIPT_REGEX.exec(body);
  const prefix = commitMatch?.[1]?.toLowerCase() ?? "";
  return prefix.length >= 7 && headSha.startsWith(prefix);
}

export function hasTrustedCleanCodexSecurityReceipt(params: {
  readonly comments: readonly CodexCommentInput[];
  readonly headSha: string;
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly baseChangedAt?: string | null | undefined;
}): boolean {
  const headSha = params.headSha.trim().toLowerCase();
  if (!SHA_PATTERN.test(headSha)) return false;

  const expectedBotLogin = params.expectedBotLogin ?? DEFAULT_CODEX_BOT_LOGIN;
  const comments = Array.isArray(params.comments) ? params.comments : [];
  return comments.some(
    (comment) =>
      isTrustedCodexCommentAuthor(comment?.user, params.expectedBotUserId, expectedBotLogin) &&
      isAfterBaseChange(comment, params.baseChangedAt) &&
      hasMatchingSecurityReceiptBody(comment?.body, headSha),
  );
}
