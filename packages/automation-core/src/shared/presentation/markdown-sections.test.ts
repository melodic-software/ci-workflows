import assert from "node:assert/strict";
import test from "node:test";

import { TEXT_RULES } from "../text-rules/text-rules.fixture.ts";
import {
  extractAcceptanceCriteria,
  extractClosingIssueNumbers,
  hasCompleteBugReproSections,
  isAnsweredSectionText,
  parseIssueBodySections,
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

test("issue body sections split at levels 2 and 3 into a plain record, and the last duplicate wins", () => {
  const sections = parseIssueBodySections(BODY);
  assert.equal(
    JSON.stringify(sections),
    JSON.stringify({ Summary: "last", Detail: "nested", Fix: "" }),
  );
  assert.equal(Object.getPrototypeOf(sections), Object.prototype);
});

test("extractMarkdownSectionByHeadings matches case-insensitively and preserves nested subheadings", () => {
  assert.equal(
    extractAcceptanceCriteria("## Summary\nHi\n\n## Acceptance criteria\n- exits 0", TEXT_RULES),
    "- exits 0",
  );

  assert.equal(
    extractAcceptanceCriteria(
      "## Acceptance Criteria (v1)\n\n### CLI\n\n- [ ] CLI exits 0\n\n## Out of scope\n- other",
      TEXT_RULES,
    ),
    "### CLI\n\n- [ ] CLI exits 0",
  );

  assert.equal(
    extractAcceptanceCriteria("####   done   WHEN \n- tests pass", TEXT_RULES),
    "- tests pass",
  );

  assert.equal(
    extractAcceptanceCriteria("## Acceptance Criteria\n   \n## Done when\n- verified", TEXT_RULES),
    "- verified",
  );

  assert.equal(extractAcceptanceCriteria("## Summary\nNo checks listed", TEXT_RULES), "");
});

test("extractMarkdownSectionByHeadings scans pathological whitespace headings in linear time", () => {
  const adversarial = `#${" ".repeat(60_000)}\u2028a\n## Acceptance criteria ##\n- linear`;
  const before = process.threadCpuUsage();
  const section = extractAcceptanceCriteria(adversarial, TEXT_RULES);
  const { user, system } = process.threadCpuUsage(before);
  assert.equal(section, "- linear");
  assert.ok(user + system < 50_000, `took ${(user + system) / 1000} ms of CPU time`);
});

const TEXT_BETWEEN_CODE_MARKERS = "Escape `<!--`.\n## Related\nCloses #7\nand `-->`.";

test("comment markers in code hide neither a section nor a closing reference", () => {
  assert.deepEqual(Object.keys(parseIssueBodySections(TEXT_BETWEEN_CODE_MARKERS)), ["Related"]);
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
  assert.deepEqual(parseIssueBodySections(body), {
    Summary: "Use ``` here.",
    Fix: "`a` and ``` there.",
    Related: "",
  });
});

test("a fence in an HTML block hides its headings and closing references, but not the text around it", () => {
  const body =
    "## Summary\n<details>\nkept\n```\n## Fix\nCloses #9\n<!-- a\n```\nCloses #9 -->\nlast\n</details>";
  assert.deepEqual(parseIssueBodySections(body), {
    Summary: "<details>\nkept\n\nlast\n</details>",
  });
  assert.deepEqual(extractClosingIssueNumbers(body), []);
  const fenceInComment = "<div>\n<!--\n```\n-->\n## Fix\ntext";
  assert.deepEqual(parseIssueBodySections(fenceInComment), { Fix: "text" });
});

const OUTCOME = "## Expected behavior\nExits 0.\n\n## Actual behavior\nCrashes.";

for (const [steps, isComplete] of [
  ["## Steps to reproduce\n1. Run it", true],
  ["## Steps to reproduce\n```sh\nnpm test\n```", true],
  ["## Reproduction\n\n**Steps:** Run `npm test`.", true],
  ["## Reproduction\n\n- **Steps**: Run it.\n- **Version:** Unknown", true],
  ["### Reproduction\n**Steps:**\n\n1. Run it\n2. Wait\n\n**Version:** 1.2", true],
  ["## Reproduction\n**Steps:**\n```sh\nnpm test\n```", true],
  ["## Reproduction\n**Steps:**\n```sh\nnpm test\n```\n**Version:** 1.2", true],
  ["## Reproduction\n**Steps:**\n- **Open:** the app\n- **Click:** Save", true],
  ["## Reproduction\n- **Steps:**\n  - **Open:** the app\n- **Version:** 1.2", true],
  ["## Reproduction\n- **Steps:**\n- **Version:** 1.2", false],
  ["## Reproduction\n**Steps:**\n- **Trigger:** a push to main", false],
  ["## Reproduction\n**Steps:**\n- **Frequency:** 3 of 10", false],
  ["## Reproduction\n**Steps:**\n- **Version:** Unknown", false],
  ["## Reproduction\n**Steps:**\n- **Command:** Unverified, read in the code", false],
  ["## Reproduction\n**Steps:** Unknown\n- **Version:** 1.2", false],
  ["## Reproduction\n**Steps:** Unknown\n**Version:** 1.2", false],
  ["## Reproduction\n- Steps: Unknown\n- Version: 1.2", false],
  ["## Reproduction\n**Version:** 1.2", false],
  ["## Reproduction\n**Steps:** Undecided.", false],
  ["## Reproduction\n**Steps:** **Unverified:** it may need two runs", false],
  ["## Steps to reproduce\nUnverified, read in the code", false],
  ["## Steps to reproduce\n_No response_", false],
  ["", false],
] as const) {
  test(`a bug ${isComplete ? "has" : "lacks"} steps with ${JSON.stringify(steps)}`, () => {
    assert.equal(hasCompleteBugReproSections(`${steps}\n\n${OUTCOME}`, TEXT_RULES), isComplete);
  });
}

test("a section that follows a code block without a blank line is read", () => {
  const body = `## Steps to reproduce\n1. Run\n\`\`\`\nx\n\`\`\`\n${OUTCOME}`;
  assert.equal(hasCompleteBugReproSections(body, TEXT_RULES), true);
});

test("a placeholder is no answer, and a sentence that only begins like one is", () => {
  for (const text of [
    "",
    "Unknown",
    "**Undecided.**",
    "- [ ] Unknown\n- [ ] Undecided",
    "Unverified: it may exit 0",
    "- [ ] Unverified: it may exit 0",
    "The list:\n- Unknown",
    "- [ ]",
    "- [ ]\n- [x]\n",
    "- [ ] **Export:**",
    "- [ ] **Export:**\n  Unknown",
    "- [ ] **Unverified:**\n  it may exit 0",
    "- [ ] Unknown\n  because nobody looked",
    "- [ ] **Export:**\n\nUnrelated text.",
    "- [ ] **Export:**\n### Next",
    "-",
    "1.",
  ]) {
    assert.equal(isAnsweredSectionText(text, TEXT_RULES), false, text);
  }
  for (const text of [
    "Unknown flags are refused.",
    "- [ ] Undecided votes count as no",
    "- [ ] **Export:**\n writes the file",
    "- [ ] **Export:**\nwrites the file",
    "- [ ] **Export:**\n\n  writes the file",
    "- [ ] **Export:**\n  - writes the file",
    "- [ ] Unknown\n- [ ] Exits 0",
    "### CLI\n\n- [ ] Exits 0",
  ]) {
    assert.equal(isAnsweredSectionText(text, TEXT_RULES), true, text);
  }
});
