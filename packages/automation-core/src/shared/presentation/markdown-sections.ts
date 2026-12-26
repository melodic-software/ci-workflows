import { extractMarkdownHeading } from "../runtime/string-scan.ts";
import { sanitizeInlineText, textOutsideFences } from "./sanitizer.ts";

export function parseMarkdownSections(
  markdown: string,
  maxLevel: number,
): ReadonlyMap<string, string> {
  const sections = new Map<string, string>();
  let currentHeading: string | undefined;
  let buffer: string[] = [];

  for (const line of textOutsideFences(markdown).split(/\r?\n/)) {
    const heading = extractMarkdownHeading(line.trim(), 2, maxLevel);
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

export const ACCEPTANCE_CRITERIA_HEADINGS: readonly string[] = Object.freeze([
  "Acceptance Criteria",
  "Done when",
]);

function normalizeSectionHeading(heading: string): string {
  return heading.trim().replaceAll(/\s+/gu, " ").toLowerCase();
}

export function findIssueBodySection(
  sections: Readonly<Record<string, string>>,
  headings: readonly string[],
): string {
  const byNormalizedHeading = new Map<string, string>();
  for (const [heading, text] of Object.entries(sections)) {
    const normalized = normalizeSectionHeading(heading);
    if (normalized.length > 0) {
      byNormalizedHeading.set(normalized, text);
    }
  }
  for (const candidate of headings) {
    const value = byNormalizedHeading.get(normalizeSectionHeading(candidate));
    if (value !== undefined && value.trim().length > 0) {
      return value;
    }
  }
  return "";
}
