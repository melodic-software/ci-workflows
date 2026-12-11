/**
 * Pure Policy Pass: trusted issue comment filtering, sanitization, and bounding
 * for staged `work-resolve` context payloads (zero Node builtins, zero I/O).
 */

import { isTrustedOrgActor } from "../../shared/trusted-actors.ts";
import { truncateUtf8ToBytes, utf8ByteLength } from "../../shared/utf8.ts";

export const DEFAULT_MAX_WORK_COMMENTS = 20;
export const DEFAULT_MAX_WORK_COMMENT_BYTES = 2400;
export const DEFAULT_MAX_WORK_COMMENTS_BYTES = 16000;

const TRUNCATION_SUFFIX = "\n...[truncated]";
const INVISIBLE_UNICODE_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const PURE_NOISE_BOT_MARKERS: readonly RegExp[] = Object.freeze([
  /<!--\s*work-item-lease\b/iu,
  /<!--\s*issue-admission-record\b/iu,
  /<!--\s*intake-triage\s+(?:admission|verdict)\b/iu,
  /<!--\s*claude-lane\s+triage-sweep\b/iu,
  /<!--\s*factory-work-failure\b/iu,
  /<!--\s*factory-dossier-failure\b/iu,
]);

export interface RawIssueCommentInput {
  readonly id?: number | null | undefined;
  readonly user?:
    | {
        readonly login?: string | undefined;
        readonly type?: string | undefined;
      }
    | null
    | undefined;
  readonly author_association?: string | undefined;
  readonly authorLogin?: string | undefined;
  readonly authorType?: string | undefined;
  readonly authorAssociation?: string | undefined;
  readonly created_at?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly body?: string | null | undefined;
}

export interface SanitizeWorkCommentOptions {
  readonly stripBotFooter?: boolean | undefined;
}

export interface SelectWorkCommentsOptions {
  readonly maxComments?: number | undefined;
  readonly maxCommentBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly trustedOrgBots?: readonly string[] | undefined;
}

export interface WorkContextComment {
  readonly id: number | null;
  readonly author: string;
  readonly author_type: "User" | "Bot";
  readonly author_association: string;
  readonly trust_kind: "org-member" | "org-bot";
  readonly created_at: string;
  readonly body: string;
}

export interface SelectWorkCommentsResult {
  readonly comments: readonly WorkContextComment[];
  readonly omittedCount: number;
}

function runLength(text: string, start: number, ch: string): number {
  let len = 0;
  while (text[start + len] === ch) len += 1;
  return len;
}

function matchFenceOpen(line: string): { ch: string; len: number } | null {
  let indent = 0;
  while (line[indent] === " ") indent += 1;
  if (indent > 3) return null;
  const ch = line[indent] ?? "";
  if (ch !== "`" && ch !== "~") return null;
  const len = runLength(line, indent, ch);
  if (len < 3) return null;
  const info = line.slice(indent + len);
  if (ch === "`" && info.includes("`")) return null;
  return { ch, len };
}

function isFenceClose(line: string, ch: string, openLen: number): boolean {
  let indent = 0;
  while (line[indent] === " ") indent += 1;
  if (indent > 3) return false;
  if (line[indent] !== ch) return false;
  const len = runLength(line, indent, ch);
  return len >= openLen && /^[ \t]*$/u.test(line.slice(indent + len));
}

function findClosingBackticks(
  text: string,
  from: number,
  ticks: number,
): number {
  for (let i = from; i < text.length; ) {
    if (text[i] === "\n" && text[i + 1] === "\n") return -1;
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    const len = runLength(text, i, "`");
    if (len === ticks) return i + len;
    i += len;
  }
  return -1;
}

function consumeLineFence(
  text: string,
  lineStart: number,
): { end: number } | null {
  const nl = text.indexOf("\n", lineStart);
  const firstLine =
    nl === -1 ? text.slice(lineStart) : text.slice(lineStart, nl);
  const open = matchFenceOpen(firstLine);
  if (!open) return null;
  if (nl === -1) return { end: text.length };

  let pos = nl + 1;
  while (pos <= text.length) {
    const nextNl = text.indexOf("\n", pos);
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    if (isFenceClose(text.slice(pos, lineEnd), open.ch, open.len)) {
      return { end: nextNl === -1 ? text.length : nextNl + 1 };
    }
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }
  return { end: text.length };
}

/**
 * Strip HTML comments (`<!-- ... -->`, including unclosed markers and orphan `-->`)
 * outside CommonMark fenced code blocks and inline code spans in linear time.
 */
function stripOutsideHtmlComments(markdown: string): string {
  const text = markdown.replace(/\r\n?/gu, "\n");
  const out: string[] = [];
  let i = 0;
  let inComment = false;
  const unmatchedTicks = new Set<number>();

  while (i < text.length) {
    if (inComment) {
      const closeIdx = text.indexOf("-->", i);
      if (closeIdx === -1) break;
      i = closeIdx + 3;
      inComment = false;
      continue;
    }

    if (i === 0 || text[i - 1] === "\n") {
      if (text[i] === "\n") unmatchedTicks.clear();
      const fence = consumeLineFence(text, i);
      if (fence) {
        out.push(text.slice(i, fence.end));
        i = fence.end;
        unmatchedTicks.clear();
        continue;
      }
    }

    if (text.startsWith("<!--", i)) {
      inComment = true;
      i += 4;
      continue;
    }
    if (text.startsWith("-->", i)) {
      i += 3;
      continue;
    }
    if (text[i] === "`") {
      const ticks = runLength(text, i, "`");
      const closeEnd = unmatchedTicks.has(ticks)
        ? -1
        : findClosingBackticks(text, i + ticks, ticks);
      if (closeEnd !== -1) {
        out.push(text.slice(i, closeEnd));
        i = closeEnd;
        continue;
      }
      unmatchedTicks.add(ticks);
      out.push(text.slice(i, i + ticks));
      i += ticks;
      continue;
    }

    if (text[i] === "\n" && text[i + 1] === "\n") {
      unmatchedTicks.clear();
    }
    out.push(text[i] ?? "");
    i += 1;
  }
  return out.join("");
}

function stripTrailingBotFooter(text: string): string {
  const lines = text.split("\n");
  while (lines.length > 0) {
    const last = (lines[lines.length - 1] ?? "").trim();
    if (last === "") {
      lines.pop();
      continue;
    }
    if (/^<sub>.*<\/sub>$/iu.test(last)) {
      lines.pop();
      if ((lines[lines.length - 1] ?? "").trim() === "---") {
        lines.pop();
      }
      continue;
    }
    break;
  }
  return lines.join("\n");
}

function boundCommentBody(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffixBytes = utf8ByteLength(TRUNCATION_SUFFIX);
  if (maxBytes <= suffixBytes) {
    return truncateUtf8ToBytes(text, maxBytes);
  }
  return `${truncateUtf8ToBytes(text, maxBytes - suffixBytes)}${TRUNCATION_SUFFIX}`;
}

/**
 * Sanitize an issue comment body for prompt/context consumption by removing
 * invisible BiDi/tag control characters, non-code HTML comment markers, and
 * optional trailing automation metadata footers.
 */
export function sanitizeWorkCommentBody(
  rawBody: string | null | undefined,
  options: SanitizeWorkCommentOptions = {},
): string {
  const noInvisible = String(rawBody ?? "").replace(INVISIBLE_UNICODE_RE, "");
  let cleaned = stripOutsideHtmlComments(noInvisible);
  if (options.stripBotFooter) {
    cleaned = stripTrailingBotFooter(cleaned);
  }
  return cleaned
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function isPureMachineNoiseBotComment(rawBody: string): boolean {
  const normalized = rawBody.replace(INVISIBLE_UNICODE_RE, "");
  return PURE_NOISE_BOT_MARKERS.some((pattern) => pattern.test(normalized));
}

function normalizePositiveInt(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Filter raw issue comments to trusted org members and verified org bots,
 * drop empty or pure machine-noise comments, sanitize bodies, and bound count
 * and byte budget while keeping the newest decisions in chronological order.
 */
export function selectTrustedWorkComments(
  rawComments: readonly RawIssueCommentInput[],
  options: SelectWorkCommentsOptions = {},
): SelectWorkCommentsResult {
  const maxComments = normalizePositiveInt(
    options.maxComments,
    DEFAULT_MAX_WORK_COMMENTS,
  );
  const maxCommentBytes = normalizePositiveInt(
    options.maxCommentBytes,
    DEFAULT_MAX_WORK_COMMENT_BYTES,
  );
  const maxTotalBytes = normalizePositiveInt(
    options.maxTotalBytes,
    DEFAULT_MAX_WORK_COMMENTS_BYTES,
  );

  const eligible: WorkContextComment[] = [];
  for (const comment of rawComments) {
    if (!comment || typeof comment !== "object") continue;
    const authorLogin = String(
      comment.user?.login ?? comment.authorLogin ?? "",
    ).trim();
    const rawType = String(
      comment.user?.type ?? comment.authorType ?? "User",
    ).trim();
    const authorAssociation = String(
      comment.author_association ?? comment.authorAssociation ?? "",
    )
      .trim()
      .toUpperCase();

    const trust = isTrustedOrgActor({
      authorLogin,
      authorType: rawType,
      authorAssociation,
      ...(options.trustedOrgBots !== undefined
        ? { trustedOrgBots: options.trustedOrgBots }
        : {}),
    });
    if (!trust.trusted) continue;
    const trustKind =
      trust.actorKind === "org-bot"
        ? ("org-bot" as const)
        : ("org-member" as const);

    const rawBody = String(comment.body ?? "");
    if (trustKind === "org-bot" && isPureMachineNoiseBotComment(rawBody)) {
      continue;
    }

    const sanitized = sanitizeWorkCommentBody(rawBody, {
      stripBotFooter: trustKind === "org-bot",
    });
    if (sanitized === "") continue;

    const boundedBody = boundCommentBody(sanitized, maxCommentBytes);
    if (boundedBody === "") continue;

    eligible.push(
      Object.freeze({
        id: typeof comment.id === "number" ? comment.id : null,
        author: authorLogin,
        author_type: trustKind === "org-bot" ? "Bot" : "User",
        author_association: authorAssociation,
        trust_kind: trustKind,
        created_at: String(comment.created_at ?? comment.createdAt ?? ""),
        body: boundedBody,
      }),
    );
  }

  const keptReverse: WorkContextComment[] = [];
  let usedBytes = 0;
  for (let idx = eligible.length - 1; idx >= 0; idx -= 1) {
    if (keptReverse.length >= maxComments) break;
    const item = eligible[idx];
    if (!item) continue;
    const itemBytes = utf8ByteLength(item.body);
    if (usedBytes + itemBytes <= maxTotalBytes) {
      keptReverse.push(item);
      usedBytes += itemBytes;
      continue;
    }
    if (keptReverse.length === 0 && maxTotalBytes > 0) {
      const clippedBody = boundCommentBody(
        item.body,
        Math.min(maxCommentBytes, maxTotalBytes),
      );
      if (clippedBody !== "") {
        keptReverse.push(Object.freeze({ ...item, body: clippedBody }));
      }
    }
    break;
  }

  keptReverse.reverse();
  return Object.freeze({
    comments: Object.freeze(keptReverse),
    omittedCount: Math.max(0, eligible.length - keptReverse.length),
  });
}
