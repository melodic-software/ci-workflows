import { normalizeEmDashes, stripBiDiControlChars } from "../runtime/text-view.ts";
import { redactSensitiveTokens } from "../runtime/token-redaction.ts";

export { normalizeEmDashes, stripBiDiControlChars };

const ZERO_WIDTH_SPACE = "\u200B";

export function neutralizeMentions(text: string): string {
  return text.replaceAll(/@(?=[A-Za-z0-9_-])/g, `@${ZERO_WIDTH_SPACE}`);
}

export function neutralizeHtmlComments(text: string): string {
  return text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
}

export function escapeHtmlAngles(text: string): string {
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapePlainText(text: string): string {
  return redactSensitiveTokens(normalizeEmDashes(stripBiDiControlChars(text)))
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll(/[\\`~]/gu, "\\$&");
}

function stripFencedBlocks(text: string, fence: string): string {
  let cursor = 0;
  let out = "";
  while (true) {
    const start = text.indexOf(fence, cursor);
    if (start < 0) break;
    const nlIdx = text.indexOf("\n", start + fence.length);
    if (nlIdx < 0) break;
    const closeIdx = text.indexOf(fence, nlIdx + 1);
    if (closeIdx < 0) break;
    out += text.slice(cursor, start);
    cursor = closeIdx + fence.length;
  }
  return out + text.slice(cursor);
}

const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";
const SHORTEST_COMMENT = "<!-->";
const LITERAL_TEXT_OR_COMMENT_OPEN = /\\[\\`<]|`[^`\n]+`|<!--/gu;

const FENCE_OPEN = /^ {0,3}(?<fence>`{3,}(?![^`]*`)|~{3,})/u;
const QUOTE_MARKER = /^ {0,3}> ?/u;
const ITEM_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )|[ \t])/u;

interface MarkdownLine {
  readonly containers: readonly RegExp[];
  readonly rest: string;
}

function insideItem(indent: number): RegExp {
  return new RegExp(`^(?:\\s*$| {${indent}}| {0,3}\\t)`, "u");
}

function continueContainers(containers: readonly RegExp[], line: string): MarkdownLine {
  let rest = line;
  for (const [depth, container] of containers.entries()) {
    if (rest.trim() === "") {
      const quote = containers.indexOf(QUOTE_MARKER, depth);
      return { containers: quote < 0 ? containers : containers.slice(0, quote), rest };
    }
    const lead = container.exec(rest);
    if (lead === null) return { containers: containers.slice(0, depth), rest };
    rest = rest.slice(lead[0].length);
  }
  return { containers, rest };
}

function openContainers(line: MarkdownLine): MarkdownLine {
  const containers = [...line.containers];
  let { rest } = line;
  while (true) {
    const quote = QUOTE_MARKER.exec(rest);
    const marker = quote ?? ITEM_MARKER.exec(rest);
    if (marker === null) return { containers, rest };
    containers.push(quote ? QUOTE_MARKER : insideItem(marker[0].length));
    rest = rest.slice(marker[0].length);
  }
}

function readLine(previous: MarkdownLine, line: string): MarkdownLine {
  const continued = continueContainers(previous.containers, line);
  const opened = openContainers(continued);
  const startsBlock =
    opened.containers.length > continued.containers.length || FENCE_OPEN.test(opened.rest);
  const continuesParagraph =
    !startsBlock && previous.rest.trim() !== "" && opened.rest.trim() !== "";
  return continuesParagraph ? { containers: previous.containers, rest: opened.rest } : opened;
}

function findLineEnd(text: string, from: number): number {
  const newline = text.indexOf("\n", from);
  return newline < 0 ? text.length : newline + 1;
}

function findFenceEnd(
  text: string,
  from: number,
  fence: string,
  containers: readonly RegExp[],
): number {
  const close = new RegExp(`^ {0,3}${fence}${fence.charAt(0)}*\\s*$`, "u");
  let start = from;
  while (start < text.length) {
    const end = findLineEnd(text, start);
    const line = continueContainers(containers, text.slice(start, end));
    if (line.containers.length < containers.length) return start;
    if (close.test(line.rest)) return end;
    start = end;
  }
  return start;
}

function findCommentOpen(line: string): number {
  for (const { 0: found, index } of line.matchAll(LITERAL_TEXT_OR_COMMENT_OPEN)) {
    if (found === COMMENT_OPEN) return index;
  }
  return -1;
}

export function visibleText(markdown: string): string {
  const text = stripBiDiControlChars(markdown);
  let line: MarkdownLine = { containers: [], rest: "" };
  let visible = "";
  let copied = 0;
  let cursor = 0;
  while (cursor < text.length) {
    let end = findLineEnd(text, cursor);
    line = readLine(line, text.slice(cursor, end));
    const fence = FENCE_OPEN.exec(line.rest)?.groups?.fence;
    if (fence !== undefined) {
      cursor = findFenceEnd(text, end, fence, line.containers);
      line = { containers: line.containers, rest: "" };
      continue;
    }
    cursor = end - line.rest.length;
    for (
      let open = findCommentOpen(text.slice(cursor, end));
      open >= 0;
      open = findCommentOpen(text.slice(cursor, end))
    ) {
      const start = cursor + open;
      const close = text.indexOf(
        COMMENT_CLOSE,
        start + SHORTEST_COMMENT.length - COMMENT_CLOSE.length,
      );
      if (close < 0) return visible + text.slice(copied);
      visible += text.slice(copied, start);
      cursor = close + COMMENT_CLOSE.length;
      copied = cursor;
      end = findLineEnd(text, cursor);
    }
    cursor = end;
  }
  return visible + text.slice(copied);
}

export function stripCodeFences(text: string): string {
  return stripFencedBlocks(stripFencedBlocks(text, "```"), "~~~");
}

export function sanitizeInlineText(text: string): string {
  return neutralizeMentions(neutralizeHtmlComments(toSafeLine(text)));
}

export function sanitizePlainTitle(text: string): string {
  return neutralizeMentions(toSafeLine(text));
}

function toSafeLine(text: string): string {
  const clean = stripBiDiControlChars(text).replaceAll(/\r?\n+|\r/g, " ");
  return redactSensitiveTokens(normalizeEmDashes(clean)).trim();
}

export function sanitizeMultilineText(text: string, maxChars?: number): string {
  const clean = stripBiDiControlChars(text).replaceAll("\r\n", "\n");
  const normalized = redactSensitiveTokens(normalizeEmDashes(clean));
  const safeComments = neutralizeHtmlComments(normalized);
  const safeMentions = neutralizeMentions(safeComments);
  if (maxChars === undefined || !Number.isFinite(maxChars)) {
    return safeMentions;
  }
  const limit = Math.max(0, Math.trunc(maxChars));
  if (safeMentions.length <= limit) {
    return safeMentions;
  }
  if (limit <= 3) {
    return safeMentions.slice(0, limit);
  }
  return `${safeMentions.slice(0, limit - 3)}...`;
}

export function escapeMarkdownTableCell(text: string): string {
  return sanitizeInlineText(text).replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

export function sanitizeLinkUrl(rawUrl: string): string | undefined {
  const trimmed = stripBiDiControlChars(rawUrl).trim();
  if (!/^https?:\/\/[^\s<>()]+$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}
