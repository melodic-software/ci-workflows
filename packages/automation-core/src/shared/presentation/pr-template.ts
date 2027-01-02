import { extractMarkdownHeading } from "../runtime/string-scan.ts";
import type { PrTextRules } from "../text-rules/text-rules.ts";
import { findMarkdownRanges, type MarkdownRange } from "./markdown-ranges.ts";
import {
  joinPrSections,
  renderPrRisk,
  renderPrVerification,
  toProseBullets,
} from "./pr-briefing.ts";
import type { PrRisk } from "./pr-risk.ts";
import {
  OBJECT_REPLACEMENT_CHARACTER,
  sanitizeMultilineText,
  visibleProse,
  visibleText,
  ZERO_WIDTH_SPACE,
} from "./sanitizer.ts";
import { boundCommentBody } from "./sticky-comment.ts";

const CLOSING_KEYWORD_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)/gi;

const NEGATED_CLOSING_PATTERN =
  /\b(?:do\s+not|don't|does\s+not|doesn't|not|never|won't|will\s+not|cannot|can't)\s+(?:auto-?)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:(?:issues?\s+)?(?<ref>(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)|(?<own>this\s+issue)|issues?)/i;

export function containsNegatedClosingKeyword(body: string): boolean {
  const stripped = visibleProse(body);
  return NEGATED_CLOSING_PATTERN.test(stripped);
}

export function extractClosingIssueNumbers(body: string): readonly string[] {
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

const REFERENCE = String.raw`(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+`;
const CLOSING_REFERENCE = String.raw`(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+${REFERENCE}`;
const LINKAGE_LINE_PATTERN = new RegExp(
  String.raw`^[ \t]*(?:[-*+][ \t]+)?(?:(?<closing>${CLOSING_REFERENCE}(?:,[ \t]*${CLOSING_REFERENCE})*\.?)|no (?:linked|related) issue\b(?:[^.\n]|\.(?=\S))*\.?(?<note>.*)|(?:refs|relates to):?[ \t]+(?<open>${REFERENCE})(?<rest>.*))$`,
  "gim",
);
const WRAPPED_SENTENCE_PATTERN =
  /^(?![ \t]*#)(.*[^\s.!?:])[ \t]*\n(?=(?:relates to|no (?:linked|related) issue)\b)/gmu;
const SECTION_HEADING_PATTERN = /^ {0,3}##[ \t]+.*$/gmu;
const ATTRIBUTION_PATTERN = /^🤖 Generated with .*$/gmu;

export interface PrTextCompletion {
  readonly summary: string;
  readonly verificationNote?: string;
  readonly unverified?: readonly string[];
  readonly risk?: PrRisk | null | undefined;
  readonly issueRef?: string | undefined;
}

interface WrittenSection {
  readonly heading: string;
  readonly content: string;
}

function findFences(text: string): readonly MarkdownRange[] {
  return findMarkdownRanges(text).filter(({ kind }) => kind === "fence" || kind === "fenceInHtml");
}

function isInside(ranges: readonly MarkdownRange[], offset: number): boolean {
  return ranges.some(({ start, end }) => offset >= start && offset < end);
}

function closeOpenFence(text: string): string {
  const probe = `${text}\n\nend`;
  const open = findFences(probe).find(({ end }) => end === probe.length);
  const marker = open && /`{3,}|~{3,}/u.exec(probe.slice(open.start))?.[0];
  return marker ? `${text}\n${marker}` : text;
}

function joinWrappedSentences(body: string): string {
  const fences = findFences(body);
  return body.replace(WRAPPED_SENTENCE_PATTERN, (line, start: string, offset: number) =>
    isInside(fences, offset) ? line : `${start} `,
  );
}

function replaceLinkageLines(text: string, closed: readonly string[]): string {
  const body = joinWrappedSentences(text);
  const fences = findFences(body);
  return body.replace(LINKAGE_LINE_PATTERN, (line, ...rest) => {
    const groups = rest.at(-1) as Record<"closing" | "note" | "open" | "rest", string | undefined>;
    if (isInside(fences, rest.at(-3) as number)) return line;
    if (groups.open === undefined) return groups.note?.trim() ?? "";
    if (groups.rest?.trim()) return `See ${groups.open}${groups.rest}`;
    return closed.includes(groups.open) ? "" : `See ${groups.open}.`;
  });
}

function takeAttribution(body: string): Readonly<Record<"text" | "attribution", string>> {
  const fences = findFences(body);
  const lines = new Set<string>();
  const text = body.replace(ATTRIBUTION_PATTERN, (line: string, offset: number) => {
    if (isInside(fences, offset)) return line;
    lines.add(line.trim());
    return "";
  });
  return { text, attribution: [...lines].join("\n") };
}

function listClosingLineRefs(body: string): readonly string[] {
  const lines = [...visibleProse(body).matchAll(LINKAGE_LINE_PATTERN)];
  return extractClosingIssueNumbers(lines.map(({ groups }) => groups?.closing ?? "").join("\n"));
}

function isLeftOpen(body: string, issueRef: string): boolean {
  const negated = visibleProse(body).matchAll(new RegExp(NEGATED_CLOSING_PATTERN, "gi"));
  return [...negated].some(({ groups }) => groups?.own || groups?.ref === issueRef);
}

function splitWrittenSections(body: string): readonly WrittenSection[] {
  const fences = findFences(body);
  const starts = [...body.matchAll(SECTION_HEADING_PATTERN)].filter(
    ({ index }) => !isInside(fences, index),
  );
  const sections = starts.map(({ 0: line, index }, position) => ({
    heading: extractMarkdownHeading(line.trim(), 2, 2) ?? "",
    content: body.slice(index + line.length, starts[position + 1]?.index).trim(),
  }));
  return [{ heading: "", content: body.slice(0, starts[0]?.index).trim() }, ...sections].map(
    ({ heading, content }) => ({ heading, content: closeOpenFence(content) }),
  );
}

export function completePrText(
  written: string,
  completion: PrTextCompletion,
  rules: PrTextRules,
): string {
  const { headings } = rules.pullRequest;
  const { summary, verificationNote = "", unverified = [], risk, issueRef } = completion;
  const { text: body, attribution } = takeAttribution(sanitizeMultilineText(written));
  const closingRefs = [
    ...(issueRef && !isLeftOpen(body, issueRef) ? [issueRef] : []),
    ...listClosingLineRefs(body),
  ];
  const sections = splitWrittenSections(replaceLinkageLines(body, closingRefs));
  const isNamed = ({ heading }: WrittenSection, name: string): boolean =>
    heading.toLowerCase() === name.toLowerCase();
  const take = (...names: readonly string[]): string =>
    sections
      .filter((section) => names.some((name) => isNamed(section, name)))
      .map(({ content }) => content)
      .filter((content) => visibleText(content).trim() !== "")
      .join("\n\n");
  const others = sections.filter(
    (section) => !["", ...Object.values(headings)].some((name) => isNamed(section, name)),
  );
  const checked = take(headings.verification);
  const note = checked.includes(verificationNote) ? "" : toProseBullets([verificationNote]);
  return joinPrSections(
    {
      summary: take("", headings.summary) || toProseBullets([summary]),
      otherSections: others
        .filter(({ content }) => content !== "")
        .map(({ heading, content }) => `## ${heading}\n\n${content}`)
        .join("\n\n"),
      verification: renderPrVerification(
        [note, checked].filter(Boolean).join(checked.startsWith("- ") ? "\n" : "\n\n"),
        unverified,
        risk,
        rules,
      ),
      risk: (risk ? "" : take(headings.risk)) || renderPrRisk(risk, rules),
      closingRefs,
      marker: attribution,
      shorten: (text, maxLength) => closeOpenFence(boundCommentBody(text, maxLength - 10)),
    },
    rules,
  );
}
