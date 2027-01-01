import { sanitizeProseLine } from "./prose-line.ts";
import { normalizeEmDashes, sanitizeInlineText } from "./sanitizer.ts";

export const MAX_PR_BRIEFING_LINES = 40;
const CLOSING_LINE_RESERVE = 2;

/** The sections that the pull request contract requires, each with what to say when a run has nothing. */
export const REQUIRED_PR_SECTIONS = [
  { heading: "Summary", aliases: [], fallback: "The run reported no summary." },
  {
    heading: "Fix",
    aliases: ["Changes"],
    fallback: "The run reported no description of the change.",
  },
  { heading: "Verification", aliases: [], fallback: "Nothing was recorded as checked." },
] as const;

export interface PrBriefingInput {
  readonly summaryLines: readonly string[];
  readonly fixLines: readonly string[];
  readonly verificationLines: readonly string[];
  /** Why the pull request closes no issue. The first line when `closingRefs` names none. */
  readonly noIssueReason: string;
  readonly closingRefs?: readonly string[];
  readonly relatedNotes?: readonly string[];
  readonly loosenedChecks?: readonly string[];
  readonly followUps?: readonly string[];
  readonly notVerified?: readonly string[];
  readonly maxLines?: number;
}

function cleanLine(line: string): string {
  return sanitizeProseLine(line, { keepsCode: true });
}

function formatClosingKeywords(closingRefs: readonly string[]): string | undefined {
  const valid = closingRefs
    .map((ref) => sanitizeInlineText(ref))
    .filter((ref) => /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+$/.test(ref));
  if (valid.length === 0) {
    return undefined;
  }
  return valid.map((ref) => `Closes ${ref}`).join(", ");
}

function buildSection(heading: string, bullets: readonly string[] | undefined): readonly string[] {
  if (bullets === undefined || bullets.length === 0) {
    return [];
  }
  return [`## ${heading}`, ...bullets.map((line) => `- ${cleanLine(line)}`)];
}

function buildRequiredSection(
  { heading, fallback }: (typeof REQUIRED_PR_SECTIONS)[number],
  lines: readonly string[],
): readonly string[] {
  const shown = lines.filter((line) => cleanLine(line).length > 0);
  return buildSection(heading, shown.length > 0 ? shown : [fallback]);
}

function buildRelatedSection(notes: readonly string[]): readonly string[] {
  const items: string[] = [];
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
    maxLines - pinnedTail.length - (pinnedTail.length > 0 ? CLOSING_LINE_RESERVE : 1),
  );
  const clippedBody = bodyLines.slice(0, availableForBody);
  const result =
    pinnedTail.length === 0 ? [...clippedBody, "..."] : [...clippedBody, "...", "", ...pinnedTail];
  return result.slice(0, maxLines).join("\n");
}

export function renderPrBriefing(input: PrBriefingInput): string {
  const maxLines = Math.max(10, Math.trunc(input.maxLines ?? MAX_PR_BRIEFING_LINES));
  const [summary, fix, verification] = REQUIRED_PR_SECTIONS;
  const linkageLine =
    formatClosingKeywords(input.closingRefs ?? []) ??
    `No related issue: ${cleanLine(input.noIssueReason)}`;
  const primarySections: (readonly string[])[] = [
    [linkageLine],
    buildRequiredSection(summary, input.summaryLines),
    buildRequiredSection(fix, input.fixLines),
    buildRequiredSection(verification, input.verificationLines),
    buildSection("Loosened checks", input.loosenedChecks),
    buildSection("Follow-ups", input.followUps),
    buildSection("Not verified", input.notVerified),
  ];
  const related = buildRelatedSection(input.relatedNotes ?? []);
  return normalizeEmDashes(enforceLineBudget(primarySections, maxLines, related));
}
