import type { ReadIssueSectionId, TextRules, TextState } from "../text-rules/text-rules.ts";
import {
  extractMarkdownSectionByHeadings,
  isNonEmptySectionText,
  startsWithName,
} from "./markdown-sections.ts";
import { textWithMarkedFences } from "./sanitizer.ts";

const OLD_HEADINGS = Object.freeze({
  acceptanceCriteria: "Done when",
  steps: "Steps to reproduce",
});

const LIST_MARKER = /^\s*(?:[-*+]|\d{1,3}[.)])(?:\s+|$)(?:\[[ x]\](?:\s+|$))?/iu;
const EMPTY_FORM_FIELD = "no response";
const LINE_LABEL =
  /^(?<indent>\s*(?:[-*+]\s+)?)(?:\*\*|__)(?<label>[^*_:]{1,60})(?::(?:\*\*|__)|(?:\*\*|__):)/u;

const isSameName = (text: string, name: string): boolean =>
  text.trim().toLowerCase() === name.toLowerCase();

const isInState = (text: string, state: TextState): boolean =>
  state.id === "unverified"
    ? startsWithName(text, state.text)
    : isSameName(text.replace(/[.!]$/u, ""), state.text);

function isAnswer(text: string, { openStates }: TextRules): boolean {
  const item = text.replace(LIST_MARKER, "");
  return [item, item.replace(LINE_LABEL, "")]
    .map((part) => part.replaceAll(/[*_`]/gu, "").trim())
    .every(
      (plain) =>
        plain !== "" &&
        !isSameName(plain.replace(/[.!]$/u, ""), EMPTY_FORM_FIELD) &&
        !openStates.some((state) => isInState(plain, state)),
    );
}

function readListItem(lines: readonly string[], start: number): string {
  const first = lines[start] ?? "";
  if (first.replace(LIST_MARKER, "").replace(LINE_LABEL, "").trim() !== "") return first;
  let next = start + 1;
  while (lines[next]?.trim() === "") next += 1;
  const following = lines[next] ?? "";
  const isPartOfItem =
    !LIST_MARKER.test(following) &&
    !/^\s*#/u.test(following) &&
    (next === start + 1 || /^\s/u.test(following));
  return isPartOfItem ? `${first} ${following.trim()}` : first;
}

export function isAnsweredSectionText(text: string, rules: TextRules): boolean {
  const isAnswered = (part: string): boolean => isAnswer(part, rules);
  const lines = text.split("\n");
  const items = lines.flatMap((line, index) =>
    LIST_MARKER.test(line) ? [readListItem(lines, index)] : [],
  );
  const startsWithItem = LIST_MARKER.test(text.trimStart());
  return (startsWithItem || isAnswered(text)) && (items.length === 0 || items.some(isAnswered));
}

const listCriteriaHeadings = ({ issue }: TextRules): readonly string[] => [
  issue.headings["acceptance-criteria"],
  OLD_HEADINGS.acceptanceCriteria,
];

export function extractAcceptanceCriteria(markdown: string, rules: TextRules): string {
  return extractMarkdownSectionByHeadings(markdown, listCriteriaHeadings(rules));
}

function extractReproductionSteps(markdown: string, { issue }: TextRules): string {
  const lines = extractMarkdownSectionByHeadings(markdown, [issue.headings.reproduction]).split(
    "\n",
  );
  const first = lines.findIndex((line) =>
    isSameName(LINE_LABEL.exec(line)?.groups?.label ?? "", issue.labels.steps),
  );
  const stepsLine = lines[first];
  if (stepsLine === undefined) return "";
  const sameLine = stepsLine.replace(LINE_LABEL, "").trim();
  const ownIndent =
    sameLine === ""
      ? (LINE_LABEL.exec(stepsLine)?.groups?.indent?.length ?? 0)
      : Number.POSITIVE_INFINITY;
  const ruleLabels = Object.values(issue.labels);
  const endsSteps = (line: string): boolean => {
    const { indent, label = "" } = LINE_LABEL.exec(line)?.groups ?? {};
    const isRuleLabel = ruleLabels.some((name) => isSameName(label, name));
    return indent !== undefined && (isRuleLabel || indent.length <= ownIndent);
  };
  const rest = lines.slice(first + 1);
  const next = rest.findIndex((line) => endsSteps(line) || /^\s*#{1,6}\s/u.test(line));
  const following = next === -1 ? rest : rest.slice(0, next);
  return [sameLine, ...following].join("\n").trim();
}

export function hasCompleteBugReproSections(markdown: string, rules: TextRules): boolean {
  const text = textWithMarkedFences(markdown);
  const read = (id: ReadIssueSectionId): string =>
    extractMarkdownSectionByHeadings(text, [rules.issue.headings[id]]);
  const steps = [
    extractReproductionSteps(text, rules),
    extractMarkdownSectionByHeadings(text, [OLD_HEADINGS.steps]),
  ];
  return (
    steps.some((part) => isAnsweredSectionText(part, rules)) &&
    [read("expected-behavior"), read("actual-behavior")].every(isNonEmptySectionText)
  );
}

export interface CriteriaNames {
  readonly acceptance_criteria_sections: readonly string[];
  readonly bug_report: {
    readonly reproduction_section: string;
    readonly steps_line: string;
    readonly old_steps_section: string;
    readonly expected_behavior_section: string;
    readonly actual_behavior_section: string;
  };
  readonly open_states: readonly Readonly<Record<"text" | "covers", string>>[];
}

export function describeCriteriaNames(rules: TextRules): CriteriaNames {
  const { headings, labels } = rules.issue;
  return {
    acceptance_criteria_sections: listCriteriaHeadings(rules),
    bug_report: {
      reproduction_section: headings.reproduction,
      steps_line: labels.steps,
      old_steps_section: OLD_HEADINGS.steps,
      expected_behavior_section: headings["expected-behavior"],
      actual_behavior_section: headings["actual-behavior"],
    },
    open_states: rules.openStates.map(({ id, text }) => ({
      text,
      covers: id === "unverified" ? "a text that starts with it" : "a text that is only this",
    })),
  };
}
