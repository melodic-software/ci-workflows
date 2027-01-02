import { normalizeEmDashes, stripBiDiControlChars } from "../runtime/text-view.ts";
import { redactSensitiveTokens } from "../runtime/token-redaction.ts";
import { findMarkdownRanges, type MarkdownRange } from "./markdown-ranges.ts";

export { normalizeEmDashes, stripBiDiControlChars };

export const ZERO_WIDTH_SPACE = "\u200B";
export const OBJECT_REPLACEMENT_CHARACTER = "\uFFFC";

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

function replaceRanges(
  markdown: string,
  replacements: Partial<Record<MarkdownRange["kind"], string>>,
): string {
  const text = stripBiDiControlChars(markdown);
  let out = "";
  let copied = 0;
  for (const { kind, start, end } of findMarkdownRanges(text)) {
    const replacement = replacements[kind];
    if (replacement === undefined || end <= copied) continue;
    out += text.slice(copied, start) + replacement;
    copied = end;
  }
  return out + text.slice(copied);
}

export function visibleText(markdown: string): string {
  return replaceRanges(markdown, { comment: "" });
}

export function visibleProse(markdown: string): string {
  return replaceRanges(markdown, {
    comment: "",
    fence: "",
    fenceInHtml: "",
    span: OBJECT_REPLACEMENT_CHARACTER,
  });
}

export function textOutsideFences(markdown: string): string {
  return replaceRanges(markdown, { comment: "", fence: "", fenceInHtml: "" });
}

export function textWithMarkedFences(markdown: string): string {
  const mark = `${OBJECT_REPLACEMENT_CHARACTER}\n`;
  return replaceRanges(markdown, { comment: "", fence: mark, fenceInHtml: mark });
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
