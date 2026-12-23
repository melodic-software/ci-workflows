import { replaceDelimitedBlocks } from "../runtime/string-scan.ts";
import { redactSensitiveTokens } from "../runtime/token-redaction.ts";

const ZERO_WIDTH_SPACE = "\u200B";
const EM_DASH = "\u2014";

const DISALLOWED_CHARS =
  /(?:[\0\u{61c}\u{200b}-\u{200f}\u{202a}-\u{202e}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{feff}\u{e0000}-\u{e007f}]|[\u{fe00}-\u{fe0f}]|[\u{e0100}-\u{e01ef}])/gu;

/** Remove BiDi override, zero-width, and invisible tag characters from untrusted input. */
export function stripBiDiControlChars(text: string): string {
  return text.replaceAll(DISALLOWED_CHARS, "");
}

/** Normalize Unicode em dashes to ASCII hyphens. */
export function normalizeEmDashes(text: string): string {
  return text.replaceAll(EM_DASH, "-");
}

/** Insert a zero-width separator after `@` before handles so GitHub mentions cannot ping users. */
export function neutralizeMentions(text: string): string {
  return text.replaceAll(/@(?=[A-Za-z0-9_-])/g, `@${ZERO_WIDTH_SPACE}`);
}

/** Neutralize HTML comment open/close tokens inside rendered markdown. */
export function neutralizeHtmlComments(text: string): string {
  return text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
}

/** Escape HTML angle brackets for plain-text slots. */
export function escapeHtmlAngles(text: string): string {
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Strip invisible characters, normalize dashes and redact tokens, then escape
 * `&`, `<`, `>`, backslash, backtick and tilde so the text adds no HTML,
 * entity, code span or fence. Other markdown still renders and mentions stay
 * live, so pass the result through sanitizeInlineText or sanitizeMultilineText.
 */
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

/** Remove HTML comments from markdown text before section/header parsing. */
export function stripHtmlComments(text: string): string {
  return replaceDelimitedBlocks(text, "<!--", "-->");
}

/** Remove triple-backtick and tilde fenced code blocks from markdown text. */
export function stripCodeFences(text: string): string {
  return stripFencedBlocks(stripFencedBlocks(text, "```"), "~~~");
}

/**
 * Sanitize untrusted single-line text for headings, bullets, and summary lines:
 * strips BiDi/invisible characters first, normalizes dashes, neutralizes comments,
 * collapses newlines, and escapes `@` mentions.
 */
export function sanitizeInlineText(text: string): string {
  return neutralizeMentions(neutralizeHtmlComments(toSafeLine(text)));
}

/** Sanitize an untrusted title. GitHub shows titles as plain text, so HTML stays as written. */
export function sanitizePlainTitle(text: string): string {
  return neutralizeMentions(toSafeLine(text));
}

function toSafeLine(text: string): string {
  const clean = stripBiDiControlChars(text).replaceAll(/\r?\n+|\r/g, " ");
  return redactSensitiveTokens(normalizeEmDashes(clean)).trim();
}

/**
 * Sanitize multi-line untrusted markdown content while preserving line structure
 * and escaping `@` mentions and HTML comments.
 */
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

/** Sanitize and escape pipe characters for safe inclusion in a Markdown table cell. */
export function escapeMarkdownTableCell(text: string): string {
  return sanitizeInlineText(text)
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|");
}

/** Neutralize untrusted URL strings for safe Markdown links (allows only http/https). */
export function sanitizeLinkUrl(rawUrl: string): string | undefined {
  const trimmed = stripBiDiControlChars(rawUrl).trim();
  if (!/^https?:\/\/[^\s<>()]+$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}
