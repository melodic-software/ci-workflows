import { replaceDelimitedBlocks } from "../runtime/string-scan.ts";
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

export function stripHtmlComments(text: string): string {
  return replaceDelimitedBlocks(text, "<!--", "-->");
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
