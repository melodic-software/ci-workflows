import assert from "node:assert/strict";
import test from "node:test";

import {
  extractClosingIssueNumbers,
  findIssueBodySection,
  parseIssueBodySections,
  parsePrTemplateSections,
  resolvePrTemplateMarkdown,
} from "./index.ts";

const BODY = [
  "intro",
  "## Summary",
  " first ",
  "### Detail",
  "nested",
  "```",
  "## Fenced",
  "```",
  "<!-- ## Hidden -->",
  "## __proto__",
  "ignored",
  "## Fix",
  "## Summary",
  "last",
].join("\n");

test("PR template sections split at level 2 and the last duplicate wins", () => {
  const sections = [...parsePrTemplateSections(BODY)];
  assert.deepEqual(
    sections.map(([heading]) => heading),
    ["Summary", "__proto__", "Fix"],
  );
  assert.deepEqual(sections[0], ["Summary", "last"]);
  assert.deepEqual(sections[2], ["Fix", ""]);
});

test("issue body sections split at levels 2 and 3 into a plain record", () => {
  const sections = parseIssueBodySections(BODY);
  assert.equal(
    JSON.stringify(sections),
    JSON.stringify({ Summary: "last", Detail: "nested", Fix: "" }),
  );
  assert.equal(Object.getPrototypeOf(sections), Object.prototype);
});

test("findIssueBodySection matches headings case-insensitively with candidate fallback", () => {
  const sentenceCase = parseIssueBodySections(
    "## Summary\nHi\n\n## Acceptance criteria\n- exits 0",
  );
  assert.equal(
    findIssueBodySection(sentenceCase, ["Acceptance Criteria", "Done when"]),
    "- exits 0",
  );

  const extraSpaces = parseIssueBodySections("###   done   WHEN \n- tests pass");
  assert.equal(
    findIssueBodySection(extraSpaces, ["Acceptance Criteria", "Done when"]),
    "- tests pass",
  );

  const emptyFirst = parseIssueBodySections(
    "## Acceptance Criteria\n   \n## Done when\n- verified",
  );
  assert.equal(
    findIssueBodySection(emptyFirst, ["Acceptance Criteria", "Done when"]),
    "- verified",
  );

  const missing = parseIssueBodySections("## Summary\nNo checks listed");
  assert.equal(findIssueBodySection(missing, ["Acceptance Criteria", "Done when"]), "");
});

test("every PR template section takes its bullets from the briefing", () => {
  assert.equal(
    resolvePrTemplateMarkdown(
      "## Summary\n\n## Changes\n\n## Verification\n\n## Related\n\n## Other\nkept",
      {
        summaryLines: ["s1", "s2"],
        fixLines: ["f"],
        verificationLines: ["v"],
        closingRefs: ["#1", "#2"],
        relatedNotes: ["n1", "n2"],
      },
    ),
    [
      "## Summary\n- s1\n- s2",
      "## Changes\n- f",
      "## Verification\n- v",
      "## Related\nCloses #1, Closes #2\n- n1\n- n2",
      "## Other\nkept",
    ].join("\n\n"),
  );
});

const TEXT_BETWEEN_CODE_MARKERS = "Escape `<!--`.\n## Related\nCloses #7\nand `-->`.";

test("comment markers in code hide neither a section nor a closing reference", () => {
  assert.deepEqual([...parsePrTemplateSections(TEXT_BETWEEN_CODE_MARKERS).keys()], ["Related"]);
  assert.deepEqual(extractClosingIssueNumbers(TEXT_BETWEEN_CODE_MARKERS), ["#7"]);
});

test("a reference that people see only as code, or not at all, closes nothing", () => {
  for (const body of [
    "`<!-- Closes #9 -->`",
    "`Closes #9`",
    "- ```\n  <!-- Closes #9 -->\n\ntext",
    "``<!-- Closes #9 -->`",
    "Closes `x` #9",
  ]) {
    assert.deepEqual(extractClosingIssueNumbers(body), [], body);
  }
  assert.deepEqual(extractClosingIssueNumbers("`a\nb` Closes #7 `c`"), ["#7"]);
});

test("only a fence at the start of a line hides a heading", () => {
  const body = "## Summary\nUse ``` here.\n## Fix\n`a` and ``` there.\n## Related\n~~~\n## Fenced";
  assert.deepEqual(
    [...parsePrTemplateSections(body)],
    [
      ["Summary", "Use ``` here."],
      ["Fix", "`a` and ``` there."],
      ["Related", ""],
    ],
  );
});

test("a fence in an HTML block hides its headings and closing references, but not the text around it", () => {
  const body =
    "## Summary\n<details>\nkept\n```\n## Fix\nCloses #9\n<!-- a\n```\nCloses #9 -->\nlast\n</details>";
  assert.deepEqual(
    [...parsePrTemplateSections(body)],
    [["Summary", "<details>\nkept\n\nlast\n</details>"]],
  );
  assert.deepEqual(extractClosingIssueNumbers(body), []);
  const fenceInComment = "<div>\n<!--\n```\n-->\n## Fix\ntext";
  assert.deepEqual([...parsePrTemplateSections(fenceInComment)], [["Fix", "text"]]);
});
