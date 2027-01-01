import assert from "node:assert/strict";
import { test } from "node:test";

import { findNamedIssues } from "./ad-hoc-named-issues.ts";

const REPOSITORY = "melodic-software/ci-workflows";
const numbersIn = (text: string) =>
  findNamedIssues([text], REPOSITORY).map((named) =>
    "number" in named ? named.number : named.reference,
  );

test("a task names an issue by number, by repository and number, or by address", () => {
  for (const [text, expected] of [
    ["Do #12.", [12]],
    ["(#12), `#13`/#14", [12, 13, 14]],
    ["Do Melodic-Software/CI-Workflows#12 and #12", [12]],
    ["https://github.com/melodic-software/ci-workflows/issues/12#issuecomment-99", [12]],
    ["[the fix](https://github.com/melodic-software/ci-workflows/pull/12/files)", [12]],
    ["melodic-software/ci-workflows#12/3", [12]],
    ["melodic-software/ci-workflows#12:research.md", [12]],
  ] as const) {
    assert.deepEqual(numbersIn(text), expected, text);
  }
});

test("text that only looks like a number of an issue names nothing", () => {
  for (const text of [
    "#0",
    "#12abc",
    "C#12",
    "&#39;",
    "https://example.com/#12",
    "https://github.com/melodic-software/ci-workflows/actions/runs/12",
  ]) {
    assert.deepEqual(numbersIn(text), [], text);
  }
});

test("another repository gets no number to read and uses no place in the limit", () => {
  const named = findNamedIssues(
    ["other/repo#7 https://github.com/melodic-software/standards/pull/8 #1 #2 #3", "#4 #5 #6"],
    REPOSITORY,
  );
  assert.deepEqual(
    named.map((item) => ("number" in item ? item.number : item)),
    [
      {
        reference: "other/repo#7",
        not_fetched: `It belongs to another repository. This run reads only ${REPOSITORY}.`,
      },
      {
        reference: "melodic-software/standards#8",
        not_fetched: `It belongs to another repository. This run reads only ${REPOSITORY}.`,
      },
      1,
      2,
      3,
      4,
      5,
      { reference: "#6", not_fetched: "A run reads at most 5 issues and pull requests." },
    ],
  );
});
