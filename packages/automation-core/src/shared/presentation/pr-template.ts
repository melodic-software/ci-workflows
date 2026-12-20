import { extractMarkdownHeading } from "../runtime/string-scan.ts";
import {
  MAX_PR_BRIEFING_LINES,
  type PrBriefingInput,
  renderPrBriefing,
} from "./pr-briefing.ts";
import {
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeMultilineText,
  stripCodeFences,
  stripHtmlComments,
} from "./sanitizer.ts";

const CLOSING_KEYWORD_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)/gi;

const NEGATED_CLOSING_PATTERN =
  /\b(?:do\s+not|don't|does\s+not|doesn't|not|never|won't|will\s+not|cannot|can't)\s+(?:auto-?)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+|this\s+issue|issues?)/i;

/** Detect negated closing phrases (for example a negated closing keyword before a numbered ticket). */
export function containsNegatedClosingKeyword(body: string): boolean {
  const stripped = stripCodeFences(stripHtmlComments(body));
  return NEGATED_CLOSING_PATTERN.test(stripped);
}

/**
 * Extract positive GitHub issue closing references from PR prose outside comments,
 * code fences, and negated phrases on the same line.
 */
export function extractClosingIssueNumbers(body: string): readonly string[] {
  const stripped = stripCodeFences(stripHtmlComments(body));
  const refs: string[] = [];
  for (const line of stripped.split(/\r?\n/)) {
    if (NEGATED_CLOSING_PATTERN.test(line)) {
      continue;
    }
    for (const match of line.matchAll(CLOSING_KEYWORD_PATTERN)) {
      const ref = match[1]?.trim();
      if (ref !== undefined && ref.length > 0) {
        refs.push(ref);
      }
    }
  }
  return [...new Set(refs)];
}

/** Parse level-2 Markdown template sections (`## Heading`) while ignoring fenced blocks. */
export function parsePrTemplateSections(
  markdown: string,
): ReadonlyMap<string, string> {
  const stripped = stripCodeFences(stripHtmlComments(markdown));
  const sections = new Map<string, string>();
  let currentHeading: string | undefined;
  let buffer: string[] = [];

  for (const line of stripped.split(/\r?\n/)) {
    const heading = extractMarkdownHeading(line.trim(), 2, 2);
    if (heading !== null) {
      if (currentHeading !== undefined) {
        sections.set(currentHeading, buffer.join("\n").trim());
      }
      currentHeading = sanitizeInlineText(heading);
      buffer = [];
      continue;
    }
    if (currentHeading !== undefined) {
      buffer.push(line);
    }
  }
  if (currentHeading !== undefined) {
    sections.set(currentHeading, buffer.join("\n").trim());
  }
  return sections;
}

/** Normalize an arbitrary PR body safely for mentions, em dashes, comments, and line cap. */
export function normalizePrBody(
  body: string,
  options: { readonly maxLines?: number } = {},
): string {
  const maxLines = Math.max(
    1,
    Math.trunc(options.maxLines ?? MAX_PR_BRIEFING_LINES),
  );
  const sanitized = normalizeEmDashes(sanitizeMultilineText(body).trim());
  const lines = sanitized.split("\n");
  if (lines.length <= maxLines) {
    return sanitized;
  }
  return [...lines.slice(0, maxLines - 1), "..."].join("\n");
}

function fillTemplateSection(
  heading: string,
  templateBody: string,
  briefing: PrBriefingInput,
): string {
  const lower = heading.toLowerCase();
  if (lower.includes("summary")) {
    return briefing.summaryLines
      .map((line) => `- ${sanitizeInlineText(line)}`)
      .join("\n");
  }
  if (lower === "fix" || lower.includes("change")) {
    return briefing.fixLines
      .map((line) => `- ${sanitizeInlineText(line)}`)
      .join("\n");
  }
  if (lower.includes("verif") || lower.includes("test")) {
    return briefing.verificationLines
      .map((line) => `- ${sanitizeInlineText(line)}`)
      .join("\n");
  }
  if (lower.includes("related") || lower.includes("issue")) {
    const closers = (briefing.closingRefs ?? [])
      .map((ref) => `Closes ${sanitizeInlineText(ref)}`)
      .join(", ");
    const notes = (briefing.relatedNotes ?? []).map(
      (line) => `- ${sanitizeInlineText(line)}`,
    );
    return [closers, ...notes].filter((line) => line.length > 0).join("\n");
  }
  return sanitizeMultilineText(templateBody);
}

/**
 * Populate a repository PR template when provided while honoring the concise
 * 40-line briefing contract, or render the canonical concise briefing directly.
 */
export function resolvePrTemplateMarkdown(
  templateMarkdown: string | undefined,
  briefing: PrBriefingInput,
): string {
  if (templateMarkdown === undefined || templateMarkdown.trim().length === 0) {
    return renderPrBriefing(briefing);
  }
  const templateSections = parsePrTemplateSections(templateMarkdown);
  if (templateSections.size === 0) {
    return renderPrBriefing(briefing);
  }
  const chunks: string[] = [];
  for (const [heading, body] of templateSections.entries()) {
    const content = fillTemplateSection(heading, body, briefing);
    if (content.length > 0) {
      chunks.push(`## ${heading}\n${content}`);
    }
  }
  return normalizePrBody(chunks.join("\n\n"), {
    ...(briefing.maxLines === undefined ? {} : { maxLines: briefing.maxLines }),
  });
}
