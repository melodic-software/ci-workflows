import { extractMarkdownSectionByHeadings } from "#automation-core/presentation";

export interface IssueText {
  readonly body: string;
  readonly labels: readonly string[];
  readonly issue_type?: string;
}

const LIST_ITEM = /^ ?(?:[-*+]|\d+[.)])\s+(?<text>.*)$/u;
const DONE = /^\[[xX]\]\s/u;
const OPEN_BOX = /^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s/u;
const NOTHING_OPEN = /^_?(?:no response|none)_?\.?$/iu;
const ROOT_CAUSE = "What is the root cause of the actual behavior?";

// Invariant: no open text is lost, so a section that is more than one list stays one question.
function splitQuestions(section: string): readonly string[] {
  const items: string[][] = [];
  for (const line of section.split("\n")) {
    const text = LIST_ITEM.exec(line)?.groups?.text;
    if (text !== undefined) items.push([text]);
    else if (items.length > 0 && /^(?:\s|$)/u.test(line)) items.at(-1)?.push(line);
    else return [section];
  }
  return items
    .filter(
      ([first = "", ...rest]) => !DONE.test(first) || rest.some((line) => OPEN_BOX.test(line)),
    )
    .map((lines) => lines.join("\n").replace(/^\[ \]\s+/u, ""));
}

function isBug({ body, labels, issue_type = "" }: IssueText): boolean {
  return (
    [issue_type, ...labels].some((name) => name.toLowerCase() === "bug") ||
    extractMarkdownSectionByHeadings(body, ["Actual behavior"]) !== ""
  );
}

export function readQuestions(issue: IssueText): readonly string[] {
  const section = extractMarkdownSectionByHeadings(issue.body, ["Open questions"]);
  const open = splitQuestions(section)
    .map((question) => question.trim())
    .filter((question) => question !== "" && !NOTHING_OPEN.test(question));
  if (open.length > 0) return open;
  return section === "" && isBug(issue) ? [ROOT_CAUSE] : [];
}
