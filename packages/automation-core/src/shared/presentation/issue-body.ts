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
const REMOVED_PART = "[hidden text removed]";
const REMOVED_LINE = "[text that GitHub does not show removed]";
const REMOVED_END = "\n[text after this point removed]";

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

const PLAIN_ALT = String.raw`(?:image|screenshot[\w .:-]{0,60}|[^\s"\]]{0,60})`;
const PLAIN_ATTRIBUTE = String.raw`\s{1,9}(?:alt="${PLAIN_ALT}"|(?:align|class|colspan|height|href|id|name|open|rel|rowspan|src|start|target|width)(?:="[^"\s]{0,2000}")?)`;
/** Markup that GitHub never shows as written. Nothing in it can hold a sentence. */
const UNSHOWN_MARKUP = new RegExp(
  [
    String.raw`^[\s>]*(?:[*+-]|\d{1,9}[.)])?\s*(?:\[[ x]\]\s)?\s*(?:${"`"}{3,}|~{3,})[\w+#.-]{0,40}\s*$`,
    String.raw`^[\s>]*\[[^\]\s]{1,40}\]:\s{0,9}<?[^\s<>]{1,2000}>?\s*$`,
    String.raw`^[\s>]*(?:[*+-]|\d{1,9}[.)])\s(?:\s*\[[ x]\]\s)?`,
    String.raw`!\[${PLAIN_ALT}\]\([^\s)]{0,2000}\)`,
    String.raw`\]\([^\s)]{0,2000}\)`,
    String.raw`\]\[[^\]\s]{0,40}\]`,
    String.raw`\[\^[^\]\s]{1,40}\]:?`,
    String.raw`<\/?[a-z][a-z0-9-]{0,20}(?:${PLAIN_ATTRIBUTE}){0,9}\s{0,9}\/?>`,
    String.raw`https?:\/\/[^\s<>)\]]{1,2000}`,
    String.raw`\b[0-9a-f]{7,40}\b`,
    String.raw`\b[\w.-]{1,39}\/[\w.-]{1,100}(?=#\d)`,
    ...[REMOVED_COMMENT, REMOVED_REST, REMOVED_PART].map((note) =>
      note.replace(/[[\]]/g, String.raw`\$&`),
    ),
    ":[a-z0-9_+-]{1,40}:",
    "&#?[a-z0-9]{1,31};",
  ].join("|"),
  "giu",
);
const MAX_SEARCHES = 20_000;

const lettersOf = (text: string): string =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Replace each line of an issue body that GitHub does not show, going by
 * `shown`, its plain text of the same body.
 */
export function replaceUnshownText(body: string, shown: string): string {
  const visible = lettersOf(stripBiDiControlChars(shown));
  let searches = 0;
  const find = (letters: string, from: number): number => {
    searches += 1;
    return searches > MAX_SEARCHES ? -1 : visible.indexOf(letters, from);
  };
  const isShown = (line: string): boolean => {
    const parts = line.split(UNSHOWN_MARKUP).map(lettersOf).filter(Boolean);
    const [first, ...rest] = parts;
    if (first === undefined) return true;
    for (
      let start = find(first, 0);
      start >= 0;
      start = find(first, start + 1)
    ) {
      let end = start + first.length;
      const inOrder = rest.every((letters) => {
        const next = find(letters, end);
        if (next < 0 || next - end > line.length + 100) return false;
        end = next + letters.length;
        return true;
      });
      if (inOrder) return true;
    }
    return false;
  };
  return body
    .split("\n")
    .map((line) => {
      if (isShown(line)) return line;
      const part = line.replace(/<[^<>]*>/g, REMOVED_PART);
      return part !== line && isShown(part) ? part : REMOVED_LINE;
    })
    .filter((line, i, lines) => line !== REMOVED_LINE || lines[i - 1] !== line)
    .join("\n");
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
  const cut = text.slice(0, Math.max(0, maxChars - REMOVED_END.length));
  return `${cut.replace(/[\uD800-\uDBFF]$/, "")}${REMOVED_END}`.slice(
    0,
    maxChars,
  );
}
