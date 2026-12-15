import { redactSensitiveTokens } from "../runtime/token-redaction.ts";
import {
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeMultilineText,
  stripBiDiControlChars,
  stripCodeFences,
  stripHtmlComments,
} from "./sanitizer.ts";

const DEFAULT_COMMENT_CHAR_LIMIT = 12_000;
const REMOVED_COMMENT = "[HTML comment removed]";
const REMOVED_REST = "[unclosed HTML comment and all text after it removed]";

export type IssueFormKind =
  | "bug"
  | "feature"
  | "task"
  | "agent-ready"
  | "decomposed";

export interface StructuredIssueFormInput {
  readonly kind?: IssueFormKind;
  readonly summary: string;
  readonly context?: string;
  readonly acceptanceCriteria: readonly string[];
  readonly verificationPlan: readonly string[];
  readonly outOfScope?: readonly string[];
  readonly filesLikelyAffected?: readonly string[];
  readonly constraints?: readonly string[];
  readonly parentWorkItemId?: string;
}

function appendBulletSection(
  sections: string[],
  heading: string,
  items: readonly string[] | undefined,
  checklist = false,
): void {
  if (items === undefined || items.length === 0) {
    return;
  }
  const prefix = checklist ? "- [ ] " : "- ";
  const lines = items
    .map((item) => sanitizeInlineText(item))
    .filter((item) => item.length > 0)
    .map((item) => `${prefix}${item}`);
  if (lines.length > 0) {
    sections.push(`## ${heading}\n${lines.join("\n")}`);
  }
}

/**
 * Render an agent-ready structured issue body matching `issue-body-contract`
 * headings (`Summary`, `Context`, `Acceptance Criteria`, `Verification Plan`,
 * `Out of Scope`, `Files Likely Affected`).
 */
export function renderStructuredIssueBody(
  input: StructuredIssueFormInput,
): string {
  const sections: string[] = [
    `## Summary\n${sanitizeMultilineText(input.summary).trim()}`,
  ];
  const contextParts: string[] = [];
  if (
    input.parentWorkItemId !== undefined &&
    input.parentWorkItemId.trim().length > 0
  ) {
    contextParts.push(
      `Parent work item: ${sanitizeInlineText(input.parentWorkItemId)}`,
    );
  }
  if (input.context !== undefined && input.context.trim().length > 0) {
    contextParts.push(sanitizeMultilineText(input.context).trim());
  }
  if (contextParts.length > 0) {
    sections.push(`## Context\n${contextParts.join("\n\n")}`);
  }
  appendBulletSection(
    sections,
    "Acceptance Criteria",
    input.acceptanceCriteria,
    true,
  );
  appendBulletSection(
    sections,
    "Verification Plan",
    input.verificationPlan,
    true,
  );
  appendBulletSection(sections, "Out of Scope", input.outOfScope);
  appendBulletSection(
    sections,
    "Files Likely Affected",
    input.filesLikelyAffected,
  );
  appendBulletSection(sections, "Constraints", input.constraints);
  return normalizeEmDashes(sections.join("\n\n"));
}

/** Parse level-2/3 headings from a structured issue body, ignoring comments and fences. */
export function parseIssueBodySections(
  markdown: string,
): Readonly<Record<string, string>> {
  const stripped = stripCodeFences(stripHtmlComments(markdown));
  const result: Record<string, string> = {};
  let currentHeading: string | undefined;
  let buffer: string[] = [];

  for (const line of stripped.split(/\r?\n/)) {
    const headingMatch = /^#{2,3}\s+(.+)$/.exec(line.trim());
    if (headingMatch?.[1] !== undefined) {
      if (currentHeading !== undefined) {
        result[currentHeading] = buffer.join("\n").trim();
      }
      currentHeading = sanitizeInlineText(headingMatch[1]);
      buffer = [];
      continue;
    }
    if (currentHeading !== undefined) {
      buffer.push(line);
    }
  }
  if (currentHeading !== undefined) {
    result[currentHeading] = buffer.join("\n").trim();
  }
  return result;
}

/**
 * Replace every HTML comment with a note, inside code too: telling code from
 * hidden text takes a full Markdown parser. Comments before any text need no note.
 */
export function replaceHiddenText(raw: string): string {
  const text = stripBiDiControlChars(raw).replaceAll("\r\n", "\n");
  const parts: string[] = [];
  let hasText = false;
  let position = 0;
  for (;;) {
    const open = text.indexOf("<!--", position);
    const part = text.slice(position, open < 0 ? undefined : open);
    parts.push(part);
    if (open < 0) break;
    hasText ||= /[^ \n]| {4}/.test(part);
    const close = text.indexOf("-->", open + 2);
    if (hasText) parts.push(close < 0 ? REMOVED_REST : REMOVED_COMMENT);
    if (close < 0) break;
    position = close + 3;
  }
  return parts.join("");
}

/**
 * Clean and bound work-item comment text for an agent's context file. Not for
 * text posted to GitHub: mentions are left unescaped.
 */
export function sanitizeBoundedWorkItemComment(
  body: string,
  maxChars = DEFAULT_COMMENT_CHAR_LIMIT,
): string {
  const visible = normalizeEmDashes(replaceHiddenText(body));
  const text = redactSensitiveTokens(visible).trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, Math.max(0, maxChars - 3));
  return `${cut.replace(/[\uD800-\uDBFF]$/, "")}...`.slice(0, maxChars);
}
