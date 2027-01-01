import { extractMarkdownHeading, parseMarkdownHeading } from "../runtime/string-scan.ts";
import { sanitizeInlineText, textOutsideFences, textWithMarkedFences } from "./sanitizer.ts";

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

export function isNonEmptySectionText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "_no response_";
}

const LIST_MARKER = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ x]\]\s+)?/iu;
const PLACEHOLDER = /^(?:(?:unknown|undecided|no response)[.!]?$|unverified\b)/iu;
const STEPS_LABEL = /^\s*(?:[-*+]\s+)?[*_]{0,2}steps[*_]{0,2}:[*_]{0,2}/iu;
const STEPS_END =
  /^\s*(?:#{1,6}\s|(?:[-*+]\s+)?(?:\*\*|__)[^*_:]{1,60}(?::(?:\*\*|__)|(?:\*\*|__):))/u;

function isAnswer(text: string): boolean {
  const plain = text.replace(LIST_MARKER, "").replaceAll(/[*_`]/gu, "").trim();
  return plain !== "" && !PLACEHOLDER.test(plain);
}

export function isAnsweredSectionText(text: string): boolean {
  const items = text.split("\n").filter((line) => LIST_MARKER.test(line));
  const startsWithItem = LIST_MARKER.test(text.trimStart());
  return (startsWithItem || isAnswer(text)) && (items.length === 0 || items.some(isAnswer));
}

function extractReproductionSteps(markdown: string): string {
  const lines = extractMarkdownSectionByHeadings(markdown, ["Reproduction"]).split("\n");
  const first = lines.findIndex((line) => STEPS_LABEL.test(line));
  if (first === -1) return "";
  const rest = lines.slice(first + 1);
  const next = rest.findIndex((line) => STEPS_END.test(line));
  const following = next === -1 ? rest : rest.slice(0, next);
  return [lines[first]?.replace(STEPS_LABEL, ""), ...following].join("\n").trim();
}

export function hasCompleteBugReproSections(markdown: string): boolean {
  const text = textWithMarkedFences(markdown);
  const read = (heading: string): string => extractMarkdownSectionByHeadings(text, [heading]);
  return (
    [extractReproductionSteps(text), read("Steps to reproduce")].some(isAnsweredSectionText) &&
    [read("Expected behavior"), read("Actual behavior")].every(isNonEmptySectionText)
  );
}

function normalizeSectionHeading(heading: string): string {
  return heading.trim().replaceAll(/\s+/gu, " ").toLowerCase();
}

function headingMatchesCandidate(normalizedHeading: string, normalizedCandidate: string): boolean {
  if (normalizedHeading === normalizedCandidate) {
    return true;
  }
  if (!normalizedHeading.startsWith(normalizedCandidate)) {
    return false;
  }
  const boundaryChar = normalizedHeading.charAt(normalizedCandidate.length);
  return boundaryChar.length > 0 && !/[\p{L}\p{N}_]/u.test(boundaryChar);
}

function parseHeadingLine(
  trimmedLine: string,
  minLevel: number,
  maxLevel: number,
): { readonly level: number; readonly text: string } | null {
  const parsed = parseMarkdownHeading(trimmedLine, minLevel, maxLevel);
  if (parsed === null) {
    return null;
  }
  const text = sanitizeInlineText(parsed.text);
  return text.length > 0 ? { level: parsed.level, text } : null;
}

function matchesAnyCandidate(text: string, normalizedCandidates: readonly string[]): boolean {
  const normalized = normalizeSectionHeading(text);
  return normalizedCandidates.some((candidate) => headingMatchesCandidate(normalized, candidate));
}

function collectSectionUntilLevel(
  lines: readonly string[],
  startIndex: number,
  matchedLevel: number,
): { readonly content: string; readonly nextIndex: number } {
  const buffer: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const parsed = parseHeadingLine(line.trim(), 1, 6);
    if (parsed !== null && parsed.level <= matchedLevel) {
      break;
    }
    buffer.push(line);
    index += 1;
  }
  return { content: buffer.join("\n").trim(), nextIndex: index };
}

export function extractMarkdownSectionByHeadings(
  markdown: string,
  headings: readonly string[],
  maxLevel = 4,
): string {
  const normalizedCandidates = headings
    .map((heading) => normalizeSectionHeading(heading))
    .filter((heading) => heading.length > 0);
  if (normalizedCandidates.length === 0) {
    return "";
  }
  const lines = textOutsideFences(markdown).split(/\r?\n/u);
  let index = 0;
  while (index < lines.length) {
    const parsed = parseHeadingLine((lines[index] ?? "").trim(), 1, maxLevel);
    if (parsed === null || !matchesAnyCandidate(parsed.text, normalizedCandidates)) {
      index += 1;
      continue;
    }
    const { content, nextIndex } = collectSectionUntilLevel(lines, index + 1, parsed.level);
    if (content.length > 0) {
      return content;
    }
    index = nextIndex;
  }
  return "";
}
