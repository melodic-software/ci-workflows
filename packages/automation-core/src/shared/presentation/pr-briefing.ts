import { normalizeEmDashes, sanitizeInlineText } from "./sanitizer.ts";

export const MAX_PR_BRIEFING_LINES = 40;
const CLOSING_LINE_RESERVE = 2;
const CLOSING_KEYWORD =
  /(?<![a-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?![a-z0-9])/giu;
/** In code, only a keyword right before a reference counts, so commands and paths can be copied. */
const CLOSING_KEYWORD_IN_CODE =
  /(?<![a-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=:?\s+(?:#\d|gh-\d|[\w.-]{1,100}\/[\w.-]{1,100}#\d|https?:\/\/\S{1,300}\/(?:issues|pull)\/\d))/giu;
const ISSUE_REFERENCE = /#\d|gh-\d|\/(?:issues|pull)\/\d/iu;
/** A character reference such as `&#x23;`, other than the two the sanitizer writes. */
const CHARACTER_REFERENCE = /&(?=#|(?!lt;|gt;)[a-z][a-z0-9]{1,30};)/giu;
const CODE_SPAN = /(`[^`]+`)/u;
/** Where a pair of backticks need not mean code: doubled, escaped, near a tag or in an address. */
const UNCLEAR_CODE = /``|\\`|</u;
/** An address takes in the backtick that follows it, so that one opens no code. */
const opensInAddress = (beforeCode: string): boolean =>
  /\/\/|www\./iu.test(beforeCode.split(/[ \t\n\v\f\r]/u).at(-1) ?? "");
const isUnclearCode = (line: string): boolean =>
  UNCLEAR_CODE.test(line) ||
  line
    .split("`")
    .slice(0, -1)
    .some((part, index) => index % 2 === 0 && opensInAddress(part));

export interface PrBriefingInput {
  readonly summaryLines: readonly string[];
  readonly fixLines: readonly string[];
  readonly verificationLines: readonly string[];
  readonly closingRefs?: readonly string[];
  readonly relatedNotes?: readonly string[];
  readonly loosenedChecks?: readonly string[];
  readonly followUps?: readonly string[];
  readonly notVerified?: readonly string[];
  readonly maxLines?: number;
}

function splitWords(text: string, words: RegExp): string {
  return text.replaceAll(words, (word) => `${word[0]}\u200B${word.slice(1)}`);
}

/** Clean one line of text. Only `closingRefs` may close an issue, so split closing keywords. */
function cleanLine(line: string): string {
  const clean = sanitizeInlineText(line);
  const namesIssue = ISSUE_REFERENCE.test(clean.replaceAll("\\", ""));
  const parts = isUnclearCode(clean) ? [clean] : clean.split(CODE_SPAN);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return splitWords(part, CLOSING_KEYWORD_IN_CODE);
      const text = part.replaceAll(CHARACTER_REFERENCE, "&\u200B");
      return namesIssue ? splitWords(text, CLOSING_KEYWORD) : text;
    })
    .join("");
}

function formatClosingKeywords(
  closingRefs: readonly string[],
): string | undefined {
  const valid = closingRefs
    .map((ref) => sanitizeInlineText(ref))
    .filter((ref) => /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+$/.test(ref));
  if (valid.length === 0) {
    return undefined;
  }
  return valid.map((ref) => `Closes ${ref}`).join(", ");
}

function buildSection(
  heading: string,
  bullets: readonly string[] | undefined,
): readonly string[] {
  if (bullets === undefined || bullets.length === 0) {
    return [];
  }
  return [`## ${heading}`, ...bullets.map((line) => `- ${cleanLine(line)}`)];
}

function buildRelatedSection(
  closingRefs: readonly string[],
  notes: readonly string[],
): readonly string[] {
  const items: string[] = [];
  const closingLine = formatClosingKeywords(closingRefs);
  if (closingLine !== undefined) {
    items.push(closingLine);
  }
  for (const note of notes) {
    const cleaned = cleanLine(note);
    if (cleaned.length > 0) {
      items.push(`- ${cleaned}`);
    }
  }
  if (items.length === 0) {
    return [];
  }
  return ["## Related", ...items];
}

function enforceLineBudget(
  sections: readonly (readonly string[])[],
  maxLines: number,
  pinnedTail: readonly string[],
): string {
  const bodyLines = sections
    .filter((section) => section.length > 0)
    .flatMap((section, index) => (index === 0 ? section : ["", ...section]));
  const combined =
    pinnedTail.length === 0
      ? bodyLines
      : [...bodyLines, ...(bodyLines.length > 0 ? [""] : []), ...pinnedTail];
  if (combined.length <= maxLines) {
    return combined.join("\n");
  }
  const availableForBody = Math.max(
    0,
    maxLines -
      pinnedTail.length -
      (pinnedTail.length > 0 ? CLOSING_LINE_RESERVE : 1),
  );
  const clippedBody = bodyLines.slice(0, availableForBody);
  const result =
    pinnedTail.length === 0
      ? [...clippedBody, "..."]
      : [...clippedBody, "...", "", ...pinnedTail];
  return result.slice(0, maxLines).join("\n");
}

/**
 * Render a concise <= 40-line PR briefing following filing-prs-and-issues.md
 * with required Summary, Fix, Verification, and closing-keyword Related sections.
 */
export function renderPrBriefing(input: PrBriefingInput): string {
  const maxLines = Math.max(
    10,
    Math.trunc(input.maxLines ?? MAX_PR_BRIEFING_LINES),
  );
  const primarySections: (readonly string[])[] = [
    buildSection("Summary", input.summaryLines),
    buildSection("Fix", input.fixLines),
    buildSection("Verification", input.verificationLines),
    buildSection("Loosened checks", input.loosenedChecks),
    buildSection("Follow-ups", input.followUps),
    buildSection("Not verified", input.notVerified),
  ];
  const related = buildRelatedSection(
    input.closingRefs ?? [],
    input.relatedNotes ?? [],
  );
  return normalizeEmDashes(
    enforceLineBudget(primarySections, maxLines, related),
  );
}
