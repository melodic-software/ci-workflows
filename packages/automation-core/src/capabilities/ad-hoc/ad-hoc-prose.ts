import {
  escapeTags,
  sanitizeInlineText,
  sanitizeProseBlock,
  sanitizeProseLine,
} from "#shared/presentation/index.ts";

const CLOSING_KEYWORD_RE =
  /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:)?\s*(?:https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/(\d+)|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?(?:#|gh-)(\d+))\b/giu;

function detachIssues(text: string): string {
  return text.replace(
    CLOSING_KEYWORD_RE,
    (_m, verb: string, urlNum: string | undefined, refNum: string | undefined) =>
      `${verb} (ref ${urlNum ?? refNum ?? ""})`,
  );
}

function safeLine(text: string): string {
  return sanitizeProseLine(detachIssues(sanitizeInlineText(text)));
}

export function safeProse(text: string): string {
  return escapeTags(safeLine(text));
}

export function safeProseBlock(text: string): string {
  return sanitizeProseBlock(detachIssues(text));
}

export function safeCodeSpan(text: string): string {
  return safeLine(text).replaceAll("`", "'");
}

export function shortenText(text: string, maxLength: number, notice: string): string {
  if (text.length <= maxLength) return text;
  const cut = text.slice(0, Math.max(0, maxLength - notice.length));
  const lastSpace = cut.search(/\s\S*$/u);
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}${notice}`;
}
