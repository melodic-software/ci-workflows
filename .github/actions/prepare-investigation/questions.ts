import { extractMarkdownSectionByHeadings } from "#automation-core/presentation";

export interface IssueText {
  readonly body: string;
  readonly labels: readonly string[];
  readonly issue_type?: string;
}

const LIST_ITEM = /^ ?(?:[-*+]|\d+[.)])\s+(?:\[(?<mark>[ xX])\]\s+)?(?<text>.*)$/u;
const NO_ANSWER_IN_FORM = "_no response_";
const ROOT_CAUSE = "What is the root cause of the actual behavior?";

function splitList(lines: readonly string[]): string[] {
  const items: { readonly isDone: boolean; readonly lines: string[] }[] = [];
  for (const line of lines) {
    const item = LIST_ITEM.exec(line)?.groups;
    if (item === undefined) {
      items.at(-1)?.lines.push(line);
    } else {
      items.push({
        isDone: item.mark !== undefined && item.mark !== " ",
        lines: [item.text ?? ""],
      });
    }
  }
  return items.filter(({ isDone }) => !isDone).map((item) => item.lines.join("\n"));
}

function isBug({ body, labels, issue_type = "" }: IssueText): boolean {
  return (
    [issue_type, ...labels].some((name) => name.toLowerCase() === "bug") ||
    extractMarkdownSectionByHeadings(body, ["Actual behavior"]) !== ""
  );
}

export function readQuestions(issue: IssueText): readonly string[] {
  const section = extractMarkdownSectionByHeadings(issue.body, ["Open questions"]);
  const lines = section.split("\n");
  const questions = lines.some((line) => LIST_ITEM.test(line))
    ? splitList(lines)
    : section.split(/\n\s*\n/u);
  const open = questions
    .map((question) => question.trim())
    .filter((question) => question !== "" && question.toLowerCase() !== NO_ANSWER_IN_FORM);
  if (open.length > 0) return open;
  return section === "" && isBug(issue) ? [ROOT_CAUSE] : [];
}
