import assert from "node:assert/strict";
import { test } from "node:test";

import { type IssueText, readQuestions } from "./questions.ts";

const issue = (body: string, other: Partial<IssueText> = {}): IssueText => ({
  body,
  labels: [],
  issue_type: "Feature",
  ...other,
});
const ROOT_CAUSE = ["What is the root cause of the actual behavior?"];

test("each open list item is one question, with the lines that belong to it", () => {
  const body = [
    "## Goal",
    "- not a question",
    "## Open questions",
    "",
    "- [x] Already answered",
    "  with a second line",
    "- [ ] Which file decides?",
    "  - Name the function too",
    "1. Does it work on Windows?",
    "",
    "## Context",
    "- also not a question",
  ].join("\n");
  assert.deepEqual(readQuestions(issue(body)), [
    "Which file decides?\n  - Name the function too",
    "Does it work on Windows?",
  ]);
});

test("a section that is more than one list stays one question", () => {
  for (const section of [
    "Why is it slow?\nSince version 2.\n\nWho calls it?",
    "Why is it slow on Windows? Two suspects:\n- the scanner\n- the shell",
    "### Speed\nWhy is it slow?\n\n### Names\n- Which name?",
    "- [x] Done?\n\nWhy is B slow?",
  ]) {
    assert.deepEqual(readQuestions(issue(`## Open questions\n\n${section}`)), [section]);
  }
});

test("a finished item with an open one below it is still open", () => {
  const body = "## Open questions\n\n- [x] On Linux?\n  - [ ] And on Windows?\n- [x] On a Mac?";
  assert.deepEqual(readQuestions(issue(body)), ["[x] On Linux?\n  - [ ] And on Windows?"]);
});

test("no open text is lost, whichever parts a section combines", () => {
  const parts = [
    (id: string) => `- [ ] ${id}?`,
    (id: string) => `1. Several:\n  - ${id}?\n\n  More.`,
    (id: string) => `- [x] Done\n  - [ ] ${id}?`,
    (id: string) => `### ${id}`,
    (id: string) => `${id}?\nSecond line.\n`,
  ];
  const sections = parts.flatMap((first) =>
    parts.flatMap((second) =>
      parts.map((third) => [first("Alpha"), second("Beta"), third("Gamma")].join("\n")),
    ),
  );
  for (const section of sections) {
    const asked = readQuestions(issue(`## Open questions\n\n${section}`)).join("\n");
    for (const id of ["Alpha", "Beta", "Gamma"]) assert.ok(asked.includes(id), section);
  }
});

test("a bug without the section asks for the root cause", () => {
  assert.deepEqual(readQuestions(issue("It fails.", { issue_type: "Bug" })), ROOT_CAUSE);
  assert.deepEqual(readQuestions(issue("It fails.", { labels: ["bug"] })), ROOT_CAUSE);
  assert.deepEqual(readQuestions(issue("### Actual behavior\n\nIt exits with 0.")), ROOT_CAUSE);
});

test("an issue with nothing open has no question", () => {
  assert.deepEqual(readQuestions(issue("## Goal\n\nFaster.")), []);
  assert.deepEqual(readQuestions(issue("## Open questions\n\n_No response_")), []);
  assert.deepEqual(readQuestions(issue("## Open questions\n\nNone.")), []);
  const answered = "## Actual behavior\n\nIt fails.\n\n## Open questions\n\n- [x] Why?";
  assert.deepEqual(readQuestions(issue(answered, { issue_type: "Bug" })), []);
});
