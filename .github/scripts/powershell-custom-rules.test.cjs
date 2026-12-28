"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { runPssa, settingsName, stubArgs } = require("./powershell-analysis-fixtures.cjs");

const customRuleArgs = ["-CustomRuleFolder", "rules"];

function analyzeChange({
  base,
  rename = [],
  edit = {},
  links = {},
  args = ["-CustomRuleBase", "main"],
}) {
  return runPssa({
    files: { [settingsName]: "@{}\n", "rules/One.psm1": "", ...base },
    change: { rename, edit, links },
    args: [...stubArgs, ...customRuleArgs, "-ExcludePath", "rules", ...args],
  });
}

test("a custom rule fails a file that has more findings than on the base branch, and names the count to reach", () => {
  const { status, lines } = analyzeChange({
    base: { "a.ps1": "negated\n" },
    edit: { "a.ps1": "negated negated\n", "new.ps1": "negated\n" },
  });
  assert.equal(status, 1);
  assert.deepEqual(lines, [
    "a.ps1:1:1 custom [One.psm1]",
    "a.ps1:1:9 custom [One.psm1]",
    "a.ps1 [One.psm1]: 1 before this change, 2 now. Correct findings of that rule in that file until it has 1.",
    "new.ps1:1:1 custom [One.psm1]",
    "new.ps1 [One.psm1]: 0 before this change, 1 now. Correct findings of that rule in that file until it has 0.",
    "PSScriptAnalyzer: the custom rules checked only the 2 file(s) that differ from main.",
    "",
    "PSScriptAnalyzer: 3 finding(s) across 3 file(s).",
    "Fix the code at each location above. Excluding the file, suppressing the rule or changing the settings is not a fix.",
  ]);
});

for (const [label, scenario] of [
  [
    "an edited or a renamed file",
    { edit: { "a.ps1": "negated edited\n" }, rename: ["b.ps1", "c.ps1"] },
  ],
  ["a run without a base branch", { args: [] }],
]) {
  test(`an old finding of a custom rule is listed and does not fail ${label}`, () => {
    const { status, lines } = analyzeChange({
      base: { "a.ps1": "negated\n", "b.ps1": "a renamed file\nnegated\n" },
      ...scenario,
    });
    assert.equal(status, 0);
    assert.match(lines.join("\n"), /2 finding\(s\) of the custom rules do not fail this run/u);
    assert.equal(lines.at(-1), "PSScriptAnalyzer: no new finding across 3 file(s).");
  });
}

test("the custom rules leave out a file that the change does not touch, and a new link to it", () => {
  const { status, lines } = analyzeChange({
    base: { "a.ps1": "negated\n" },
    edit: { "b.ps1": "fine\n" },
    links: { "link.ps1": "a.ps1" },
  });
  assert.equal(status, 0);
  assert.deepEqual(lines, [
    "PSScriptAnalyzer: the custom rules checked only the 1 file(s) that differ from main.",
    "PSScriptAnalyzer: clean across 4 file(s).",
  ]);
});

test("an old finding of a custom rule in an edited UTF-16 file does not fail", () => {
  const utf16 = (text) => Buffer.from(`\uFEFF${text}`, "utf16le");
  const { status, lines } = analyzeChange({
    base: { "a.ps1": utf16("negated\n") },
    edit: { "a.ps1": utf16("negated edited\n") },
  });
  assert.equal(status, 0, lines.join("\n"));
  assert.match(lines.join("\n"), /1 finding\(s\) of the custom rules do not fail this run/u);
});

test("a base branch that shares no history with the change stops the check", () => {
  const { status, stderr } = analyzeChange({ args: ["-CustomRuleBase", "absent"] });
  assert.equal(status, 2);
  assert.match(stderr, /no common commit of absent and HEAD/u);
});

test("a custom rule folder without a rule module stops the check", () => {
  for (const folder of ["empty", "absent"]) {
    const { status, stderr } = runPssa({
      files: { [settingsName]: "@{}\n", "empty/a.txt": "" },
      args: [...stubArgs, "-CustomRuleFolder", folder],
    });
    assert.equal(status, 2);
    assert.match(stderr, /has no rule module/u);
  }
});
