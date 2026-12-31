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

test("without a list, each paragraph is one question", () => {
  const body = "## Open questions\n\nWhy is it slow?\nSince version 2.\n\nWho calls it?\n";
  assert.deepEqual(readQuestions(issue(body)), [
    "Why is it slow?\nSince version 2.",
    "Who calls it?",
  ]);
});

test("a bug without the section asks for the root cause", () => {
  assert.deepEqual(readQuestions(issue("It fails.", { issue_type: "Bug" })), ROOT_CAUSE);
  assert.deepEqual(readQuestions(issue("It fails.", { labels: ["bug"] })), ROOT_CAUSE);
  assert.deepEqual(readQuestions(issue("### Actual behavior\n\nIt exits with 0.")), ROOT_CAUSE);
});

test("an issue with nothing open has no question", () => {
  assert.deepEqual(readQuestions(issue("## Goal\n\nFaster.")), []);
  assert.deepEqual(readQuestions(issue("## Open questions\n\n_No response_")), []);
  const answered = "## Actual behavior\n\nIt fails.\n\n## Open questions\n\n- [x] Why?";
  assert.deepEqual(readQuestions(issue(answered, { issue_type: "Bug" })), []);
});
