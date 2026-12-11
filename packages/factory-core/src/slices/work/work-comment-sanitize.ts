/**
 * Pure Policy Pass: Markdown comment sanitization, machine-noise detection,
 * and UTF-8 byte bounding for `work-resolve` context payloads (zero I/O).
 */

import { truncateUtf8ToBytes, utf8ByteLength } from "../../shared/utf8.ts";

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
const SUBSTANTIVE_FACTORY_BOT_MARKERS: readonly RegExp[] = Object.freeze([
  /^<!--\s*factory-intake-triage(?:\s+[^>\r\n]*?)?\s*-->/u,
  /^<!--\s*intake-triage\s+refinement(?:\s+[^>\r\n]*?)?\s*-->/u,
  /^<!--\s*factory-dossier-summary(?:\s+[^>\r\n]*?)?\s*-->/u,
  /^<!--\s*factory-work-outcome(?:\s+[^>\r\n]*?)?\s*-->/u,
]);

interface SanitizedSegment {
  readonly code: boolean;
  text: string;
}

export interface SanitizeWorkCommentOptions {
  readonly stripBotFooter?: boolean | undefined;
}

function runLength(text: string, start: number, ch: string): number {
  let len = 0;
  while (text[start + len] === ch) len += 1;
  return len;
}

function stripMarkdownContainers(line: string): string {
  let rest = line;
  while (true) {
    const match = /^(?: {0,3}>[ \t]?| {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/u.exec(
      rest,
    );
    if (!match) break;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

function matchFenceOpen(line: string): { ch: string; len: number } | null {
  const unwrapped = stripMarkdownContainers(line);
  let indent = 0;
  while (unwrapped[indent] === " ") indent += 1;
  if (indent > 3) return null;
  const ch = unwrapped[indent] ?? "";
  if (ch !== "`" && ch !== "~") return null;
  const len = runLength(unwrapped, indent, ch);
  if (len < 3) return null;
  const info = unwrapped.slice(indent + len);
  if (ch === "`" && info.includes("`")) return null;
  return { ch, len };
}

function isFenceClose(line: string, ch: string, openLen: number): boolean {
  const unwrapped = stripMarkdownContainers(line);
  let indent = 0;
  while (unwrapped[indent] === " ") indent += 1;
  if (indent > 3) return false;
  if (unwrapped[indent] !== ch) return false;
  const len = runLength(unwrapped, indent, ch);
  return len >= openLen && /^[ \t]*$/u.test(unwrapped.slice(indent + len));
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
      return { end: lineEnd };
    }
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }
  return { end: text.length };
}

function appendSegment(
  segments: SanitizedSegment[],
  code: boolean,
  text: string,
): void {
  if (text === "") return;
  const last = segments[segments.length - 1];
  if (last && last.code === code) {
    last.text += text;
    return;
  }
  segments.push({ code, text });
}

function stripOutsideHtmlComments(markdown: string): SanitizedSegment[] {
  const text = markdown.replace(/\r\n?/gu, "\n");
  const segments: SanitizedSegment[] = [];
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
        appendSegment(segments, true, text.slice(i, fence.end));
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
        appendSegment(segments, true, text.slice(i, closeEnd));
        i = closeEnd;
        continue;
      }
      unmatchedTicks.add(ticks);
      appendSegment(segments, false, text.slice(i, i + ticks));
      i += ticks;
      continue;
    }

    if (text[i] === "\n" && text[i + 1] === "\n") {
      unmatchedTicks.clear();
    }
    appendSegment(segments, false, text[i] ?? "");
    i += 1;
  }
  return segments;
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

/** Bound a UTF-8 string to `maxBytes` with an explicit truncation suffix. */
export function boundCommentBody(text: string, maxBytes: number): string {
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
  const segments = stripOutsideHtmlComments(noInvisible);
  if (options.stripBotFooter) {
    const last = segments[segments.length - 1];
    if (last && !last.code) {
      last.text = stripTrailingBotFooter(last.text);
    }
  }
  return segments
    .map((segment) =>
      segment.code
        ? segment.text
        : segment.text.replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n"),
    )
    .join("")
    .trim();
}

/** Detect pure lease, admission, or failure noise emitted by trusted org bots. */
export function isPureMachineNoiseBotComment(rawBody: string): boolean {
  const normalized = rawBody.replace(INVISIBLE_UNICODE_RE, "");
  return PURE_NOISE_BOT_MARKERS.some((pattern) => pattern.test(normalized));
}

/** Require a leading factory marker before trusting shared GITHUB_TOKEN comments. */
export function hasSubstantiveFactoryBotMarker(rawBody: string): boolean {
  const normalized = rawBody.replace(INVISIBLE_UNICODE_RE, "").trimStart();
  return SUBSTANTIVE_FACTORY_BOT_MARKERS.some((pattern) =>
    pattern.test(normalized),
  );
}
