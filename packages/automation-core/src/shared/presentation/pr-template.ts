import { parseMarkdownSections } from "./markdown-sections.ts";
import { type PrBriefingInput, REQUIRED_PR_SECTIONS, renderPrBriefing } from "./pr-briefing.ts";
import { sanitizeProseLine } from "./prose-line.ts";
import {
  OBJECT_REPLACEMENT_CHARACTER,
  sanitizeInlineText,
  sanitizeMultilineText,
  visibleProse,
  visibleText,
  ZERO_WIDTH_SPACE,
} from "./sanitizer.ts";
import { boundCommentBody, GITHUB_COMMENT_LIMIT } from "./sticky-comment.ts";

const CLOSING_KEYWORD_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)/gi;

const NEGATED_CLOSING_PATTERN =
  /\b(?:do\s+not|don't|does\s+not|doesn't|not|never|won't|will\s+not|cannot|can't)\s+(?:auto-?)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+|this\s+issue|issues?)/i;

export function containsNegatedClosingKeyword(body: string): boolean {
  const stripped = visibleProse(body);
  return NEGATED_CLOSING_PATTERN.test(stripped);
}

export function extractClosingIssueNumbers(body: string): readonly string[] {
  // Invariant: a closing word split by a zero-width space closes nothing, but visibleProse joins it.
  const stripped = visibleProse(body.replaceAll(ZERO_WIDTH_SPACE, OBJECT_REPLACEMENT_CHARACTER));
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

export function extractClosedIssueIds(body: string, repository = ""): readonly string[] {
  const local = repository.toLowerCase();
  return extractClosingIssueNumbers(body)
    .map((ref) => ref.split("#"))
    .filter(([owner = ""]) => owner === "" || local === "" || owner.toLowerCase() === local)
    .map(([, number = ""]) => number);
}

const LINKAGE_LINE_PATTERN =
  /\bno (?:linked|related) issue\b|^[ \t]*(?:[-*+][ \t]+)?(?:refs|relates to):[ \t]+(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+[ \t]*$/im;
const NO_ISSUE_LINE_PATTERN = /^[ \t]*no (?:linked|related) issue:.*(?:\r?\n)*/gim;

export function withoutContradictingNoIssueLine(body: string): string {
  if (extractClosingIssueNumbers(body).length === 0) {
    return body;
  }
  const firstSectionOrFence = body.search(/^[ \t]*(?:#{1,6}[ \t]|`{3}|~{3})/m);
  const introEnd = firstSectionOrFence === -1 ? body.length : firstSectionOrFence;
  const intro = body.slice(0, introEnd).replaceAll(NO_ISSUE_LINE_PATTERN, "");
  return (intro + body.slice(introEnd)).trim();
}

function hasIssueLinkage(body: string): boolean {
  return (
    extractClosingIssueNumbers(body).length > 0 || LINKAGE_LINE_PATTERN.test(visibleProse(body))
  );
}

type RequiredHeading = (typeof REQUIRED_PR_SECTIONS)[number]["heading"];

function lacksSections(body: string): (typeof REQUIRED_PR_SECTIONS)[number][] {
  const written = [...parsePrTemplateSections(body)]
    .filter(([, content]) => visibleText(content).trim().length > 0)
    .map(([heading]) => heading.trim().toLowerCase());
  return REQUIRED_PR_SECTIONS.filter(({ heading, aliases }) =>
    [heading, ...aliases].every((name) => !written.includes(name.toLowerCase())),
  );
}

/**
 * Adds to a body that someone else wrote what the pull request contract requires and it lacks.
 * An empty section is filled where it stands and a missing one goes at the end. Both go at the start
 * when the body would hide them: inside an unclosed code block, or past GitHub's size limit.
 */
export function completePrContract(
  body: string,
  input: {
    readonly linkageLine: string;
    readonly lines?: Partial<Readonly<Record<RequiredHeading, readonly string[]>>>;
  },
): string {
  const bounded = boundPrBody(body);
  const linkage = hasIssueLinkage(bounded) ? [] : [input.linkageLine];
  let filled = bounded;
  const added: string[] = [];
  const sections = lacksSections(bounded).map(({ heading, aliases, fallback }) => {
    const lines = (input.lines?.[heading] ?? []).filter((line) => line.trim().length > 0);
    const bullets = toBullets(lines.length > 0 ? lines : [fallback]).join("\n");
    const section = `## ${heading}\n\n${bullets}`;
    const written = new RegExp(`^##[ \\t]+(?:${[heading, ...aliases].join("|")})[ \\t]*$`, "im");
    if (written.test(filled)) {
      filled = filled.replace(written, (found) => `${found}\n\n${bullets}`);
    } else {
      added.push(section);
    }
    return section;
  });
  if (linkage.length === 0 && sections.length === 0) {
    return bounded;
  }
  const completed = boundPrBody([...linkage, filled, ...added].filter(Boolean).join("\n\n"));
  if (hasIssueLinkage(completed) && lacksSections(completed).length === 0) {
    return completed;
  }
  const [first = "", ...rest] = bounded.split("\n");
  const startsWithClosingLine = extractClosingIssueNumbers(first).length > 0;
  const lead = startsWithClosingLine ? [first] : linkage;
  const tail = startsWithClosingLine ? rest.join("\n").trim() : bounded;
  return boundPrBody([...lead, ...sections, tail].filter(Boolean).join("\n\n"));
}

export function parsePrTemplateSections(markdown: string): ReadonlyMap<string, string> {
  return parseMarkdownSections(markdown, 2);
}

export function boundPrBody(body: string): string {
  return boundCommentBody(body, GITHUB_COMMENT_LIMIT);
}

export function normalizePrBody(body: string): string {
  return boundPrBody(sanitizeMultilineText(body).trim());
}

function toBullets(lines: readonly string[]): readonly string[] {
  return lines.map((line) => `- ${sanitizeProseLine(line, { keepsCode: true })}`);
}

function fillTemplateSection(
  heading: string,
  templateBody: string,
  briefing: PrBriefingInput,
): string {
  const lower = heading.toLowerCase();
  if (lower.includes("summary")) {
    return toBullets(briefing.summaryLines).join("\n");
  }
  if (lower === "fix" || lower.includes("change")) {
    return toBullets(briefing.fixLines).join("\n");
  }
  if (lower.includes("verif") || lower.includes("test")) {
    return toBullets(briefing.verificationLines).join("\n");
  }
  if (lower.includes("related") || lower.includes("issue")) {
    const closers = (briefing.closingRefs ?? [])
      .map((ref) => `Closes ${sanitizeInlineText(ref)}`)
      .join(", ");
    const notes = toBullets(briefing.relatedNotes ?? []);
    return [closers, ...notes].filter((line) => line.length > 0).join("\n");
  }
  return sanitizeMultilineText(templateBody);
}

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
  return boundPrBody(chunks.join("\n\n").trim());
}
