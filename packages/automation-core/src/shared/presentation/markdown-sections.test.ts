import assert from "node:assert/strict";
import test from "node:test";

import {
  ACCEPTANCE_CRITERIA_HEADINGS,
  extractClosingIssueNumbers,
  extractMarkdownSectionByHeadings,
  hasCompleteBugReproSections,
  isAnsweredSectionText,
  parseIssueBodySections,
  parsePrTemplateSections,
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

test("extractMarkdownSectionByHeadings matches case-insensitively and preserves nested subheadings", () => {
  assert.equal(
    extractMarkdownSectionByHeadings(
      "## Summary\nHi\n\n## Acceptance criteria\n- exits 0",
      ACCEPTANCE_CRITERIA_HEADINGS,
    ),
    "- exits 0",
  );

  assert.equal(
    extractMarkdownSectionByHeadings(
      "## Acceptance Criteria (v1)\n\n### CLI\n\n- [ ] CLI exits 0\n\n## Out of scope\n- other",
      ACCEPTANCE_CRITERIA_HEADINGS,
    ),
    "### CLI\n\n- [ ] CLI exits 0",
  );

  assert.equal(
    extractMarkdownSectionByHeadings(
      "####   done   WHEN \n- tests pass",
      ACCEPTANCE_CRITERIA_HEADINGS,
    ),
    "- tests pass",
  );

  assert.equal(
    extractMarkdownSectionByHeadings(
      "## Acceptance Criteria\n   \n## Done when\n- verified",
      ACCEPTANCE_CRITERIA_HEADINGS,
    ),
    "- verified",
  );

  assert.equal(
    extractMarkdownSectionByHeadings("## Summary\nNo checks listed", ACCEPTANCE_CRITERIA_HEADINGS),
    "",
  );
});

test("extractMarkdownSectionByHeadings scans pathological whitespace headings in linear time", () => {
  const adversarial = `#${" ".repeat(60_000)}\u2028a\n## Acceptance criteria ##\n- linear`;
  const before = process.threadCpuUsage();
  const section = extractMarkdownSectionByHeadings(adversarial, ACCEPTANCE_CRITERIA_HEADINGS);
  const { user, system } = process.threadCpuUsage(before);
  assert.equal(section, "- linear");
  assert.ok(user + system < 50_000, `took ${(user + system) / 1000} ms of CPU time`);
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

const OUTCOME = "## Expected behavior\nExits 0.\n\n## Actual behavior\nCrashes.";

for (const [steps, isComplete] of [
  ["## Steps to reproduce\n1. Run it", true],
  ["## Steps to reproduce\n```sh\nnpm test\n```", true],
  ["## Reproduction\n\n**Steps:** Run `npm test`.", true],
  ["## Reproduction\n\n- **Steps**: Run it.\n- **Version:** Unknown", true],
  ["### Reproduction\n**Steps:**\n\n1. Run it\n2. Wait\n\n**Version:** 1.2", true],
  ["## Reproduction\n**Steps:**\n```sh\nnpm test\n```", true],
  ["## Reproduction\n**Steps:** Unknown\n**Version:** 1.2", false],
  ["## Reproduction\n**Version:** 1.2", false],
  ["## Reproduction\n**Steps:** Undecided.", false],
  ["## Reproduction\n**Steps:** **Unverified:** it may need two runs", false],
  ["## Steps to reproduce\nUnverified, read in the code", false],
  ["## Steps to reproduce\n_No response_", false],
  ["", false],
] as const) {
  test(`a bug ${isComplete ? "has" : "lacks"} steps with ${JSON.stringify(steps)}`, () => {
    assert.equal(hasCompleteBugReproSections(`${steps}\n\n${OUTCOME}`), isComplete);
  });
}

test("a placeholder is no answer, and a sentence that only begins like one is", () => {
  for (const text of [
    "",
    "Unknown",
    "**Undecided.**",
    "- [ ] Unknown\n- [ ] Undecided",
    "Unverified: it may exit 0",
    "- [ ] Unverified: it may exit 0",
    "The list:\n- Unknown",
  ]) {
    assert.equal(isAnsweredSectionText(text), false, text);
  }
  for (const text of [
    "Unknown flags are refused.",
    "- [ ] Undecided votes count as no",
    "- [ ] Unknown\n- [ ] Exits 0",
    "### CLI\n\n- [ ] Exits 0",
  ]) {
    assert.equal(isAnsweredSectionText(text), true, text);
  }
});
