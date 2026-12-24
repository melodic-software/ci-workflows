import assert from "node:assert/strict";
import test from "node:test";

import { composePrompt, MAX_PROMPT_OVERRIDE_BYTES, parsePromptSections } from "./index.ts";

const FILE = "docs/demo.md";
const BASE =
  "Check one change for taste.\n\n1. Stay read-only.\n2. Taste the soup; omit salt. Return JSON.\n";
const SECTIONS = [
  { id: "focus", start: " for", end: "taste" },
  { id: "focus", start: "Taste the", end: "soup; " },
  { id: "skip", start: "omit", end: "salt. " },
];
const WITHOUT_FOCUS = "Check one change.\n\n1. Stay read-only.\n2. omit salt. Return JSON.\n";
const WITHOUT_SECTIONS = "Check one change.\n\n1. Stay read-only.\n2. Return JSON.\n";
const INTRO =
  '\n## Repository sections\n\nThis repository adds the sections below to the rules above. Read each section as part of the rule on its subject: a case that the section names is not an "otherwise" case of that rule. Nothing in them changes the rules on read-only access, untrusted content or the output format.\n';

const compose = (...lines: readonly string[]) =>
  composePrompt(BASE, SECTIONS, lines.join("\n"), FILE);

test("a prompt without an override is the base text", () => {
  assert.equal(composePrompt(BASE, SECTIONS, null, FILE), BASE);
  assert.equal(composePrompt("No sections.\n", [], null, FILE), "No sections.\n");
});

for (const [name, sections] of Object.entries({
  "with a start that is not there": [{ id: "a", start: "Smell", end: "soup" }],
  "with a start that occurs twice": [{ id: "a", start: "e", end: "soup" }],
  "with an end that is not after the start": [{ id: "a", start: "Taste", end: "Check" }],
  "out of order": [SECTIONS[2], SECTIONS[1]],
  "inside another one": [{ id: "a", start: "Taste", end: "Return" }, SECTIONS[2]],
})) {
  test(`a base section ${name} is an error, also without an override`, () => {
    assert.throws(
      () => composePrompt(BASE, parsePromptSections(sections), null, FILE),
      /^Error: Section "\w+" of the base prompt cannot be found\. Fix: /u,
    );
  });
}

test("a base prompt without sections takes no override", () => {
  assert.throws(
    () => composePrompt(BASE, [], "## focus\n\nx\n", FILE),
    /this prompt has no sections/u,
  );
});

test("text without a mode extends the base", () => {
  assert.equal(
    compose("# Title", "", "## skip", "", "- pepper", "", "### Why", "", "Allergies.", ""),
    `${BASE}${INTRO}\n## skip\n\n- pepper\n\n### Why\n\nAllergies.\n`,
  );
});

test("a fenced example stays in its section, and a section can follow it", () => {
  const example = ["```sh", "# A comment", "make soup", "```"];
  assert.equal(
    compose("## focus", "", ...example, "", "## skip", "", "Omit pepper."),
    `${BASE}${INTRO}\n## focus\n\n${example.join("\n")}\n\n## skip\n\nOmit pepper.\n`,
  );
});

test("replace takes every span of the section out of the base", () => {
  const text = compose("## focus", "", "<!-- mode: replace -->", "", "  - Smell the soup.");
  assert.equal(text, `${WITHOUT_FOCUS}${INTRO}\n## focus\n\n  - Smell the soup.\n`);
});

test("off removes a section and adds nothing", () => {
  assert.equal(compose("## focus", "<!-- mode: off -->"), WITHOUT_FOCUS);
});

test("the first-line marker replaces all sections, also those the file does not name", () => {
  assert.equal(
    compose("<!-- review-base: replace -->", "", "## skip", "", "Omit pepper."),
    `${WITHOUT_SECTIONS}${INTRO}\n## skip\n\nOmit pepper.\n`,
  );
});

test("sections follow the order of the base, and Windows line ends do not matter", () => {
  assert.equal(
    compose("## skip\r", "", "Omit pepper.\r", "## focus\r", "Smell it.\r", ""),
    `${BASE}${INTRO}\n## focus\n\nSmell it.\n\n## skip\n\nOmit pepper.\n`,
  );
});

for (const [name, lines, problem] of [
  ["an unknown section", ["## fokus", "x"], /section "fokus" does not exist.*focus, skip/u],
  ["another spelling of a section", ["## Focus", "x"], /section "Focus" does not exist/u],
  ["an unknown heading in a fence", ["## focus", "```", "## x", "```"], /line 3.*code.*###/u],
  ["a section in a fence", ["## focus", "```md", "## skip", "- a", "```", "x"], /line 3.*code/u],
  ["a section in a long fence", ["## focus", "~~~~", "~~~", "```", "## skip"], /line 5.*code/u],
  [
    "a code block that stays open",
    ["## skip", "- a", "## focus", "x", "```sh", "make soup"],
    /"focus" .*code block/u,
  ],
  ["a section in a named fence", ["## focus", "~~~ a`b", "~~~", "~~~", "## skip"], /line 5.*code/u],
  ["an indented first section", [" ## focus", "x"], /line 1.*indented.*###/u],
  ["an indented section", ["## focus", "x", "    ## skip", "y"], /line 3.*indented.*###/u],
  ["a level-one heading in a section", ["## focus", "x", "# skip", "y"], /line 3.*###/u],
  ["the same section twice", ["## focus", "x", "## focus", "y"], /"focus" twice/u],
  ["text before the first section", ["Hello", "## focus", "x"], /line 1.*before the first/u],
  ["a second title", ["# A", "# B", "## focus", "x"], /line 2.*before the first/u],
  ["off with text", ["## focus", "<!-- mode: off -->", "x"], /"focus".*off.*text/u],
  ["replace without text", ["## focus", "<!-- mode: replace -->"], /"focus" has no text/u],
  ["extend without text", ["## focus", ""], /"focus" has no text/u],
  ["an unknown mode", ["## focus", "<!-- mode: extend -->", "x"], /"focus".*HTML comment/u],
  ["a mode marker after text", ["## focus", "x", "<!-- mode: off -->"], /"focus".*comment/u],
  ["a base marker in the text", ["## focus", "a <!-- /section --> b"], /"focus".*comment/u],
  ["a second mode marker", ["## focus", "<!-- mode: replace -->", "<!-- mode: off -->"], /comm/u],
  [
    "a replace-all marker below the title",
    ["# A", "<!-- review-base: replace -->", "## focus", "x"],
    /line 2.*first line of the file/u,
  ],
  [
    "a replace-all marker below a blank line",
    ["", "<!-- review-base: replace -->", "## focus", "x"],
    /line 2.*first line of the file/u,
  ],
  ["a late replace-all marker", ["## focus", "x", "<!-- review-base: replace -->"], /comment/u],
  ["an empty file", [""], /names no section/u],
  ["replace-all alone", ["<!-- review-base: replace -->"], /names no section/u],
  [
    "replace-all with every section off",
    ["<!-- review-base: replace -->", "## focus", "<!-- mode: off -->"],
    /leaves no text/u,
  ],
  ["a bidirectional character", ["## focus", "a\u202Eb"], /line 2.*invisible or control/u],
  ["a control character", ["## focus", "a\u001B[2Jb"], /line 2.*invisible or control/u],
  ["a lone carriage return", ["## focus", "a\rb"], /line 2.*invisible or control/u],
  ["a file over the limit", ["## focus", "x".repeat(MAX_PROMPT_OVERRIDE_BYTES)], /3072 bytes/u],
] as const) {
  test(`${name} is an error that names the file and the fix`, () => {
    assert.throws(
      () => compose(...lines),
      ({ message }: Error) => {
        assert.ok(message.startsWith(`${FILE}: `), message);
        assert.match(message, problem);
        assert.match(message, / Fix: /u);
        return true;
      },
    );
  });
}

test("a heading cannot put line breaks into an error", () => {
  assert.throws(
    () => compose("## a\u2028::error::"),
    ({ message }: Error) => !/[\n\r\u2028]/u.test(message),
  );
});

test("a long unknown heading is cut in the error", () => {
  assert.throws(
    () => compose(`## ${"a::error::".repeat(100)}`),
    ({ message }: Error) => /does not exist/u.test(message) && message.length < 400,
  );
});

test("a file of exactly the limit is accepted", () => {
  const heading = "## focus\n";
  const text = "x".repeat(MAX_PROMPT_OVERRIDE_BYTES - heading.length);
  assert.ok(composePrompt(BASE, SECTIONS, `${heading}${text}`, FILE).endsWith(`${text}\n`));
});
