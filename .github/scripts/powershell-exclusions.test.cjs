"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { runPssa, settingsName, stubArgs } = require("./powershell-analysis-fixtures.cjs");

const analyzeWithExclusions = (exclusions, files, args = []) =>
  runPssa({
    files: { [settingsName]: "@{}\n", ...files },
    args: [...stubArgs, "-Exclusion", exclusions, ...args],
  });

test("an exclusion leaves out whole files, or one rule in them, and the log says why", () => {
  const files = {
    ".hooks/a.ps1": "violation\n",
    "gen/deep/b.ps1": "violation\n",
    "gen/c.ps1": "violation\n",
    "gen+/d.ps1": "violation\n",
  };
  for (const [exclusion, judged, notice] of [
    [
      { glob: "gen/**", reason: "generated" },
      [".hooks/a.ps1", "gen+/d.ps1"],
      'left out 2 file(s) that match "gen/**", because "generated"',
    ],
    [
      { glob: "**/*.ps1", rule: "PSPlanted", reason: "the owner" },
      [],
      'left out "PSPlanted" in 4 file(s) that match "**/*.ps1", because "the owner"',
    ],
    [
      { glob: "gen/*.ps1", rule: "PSPlanted", reason: "x" },
      [".hooks/a.ps1", "gen+/d.ps1", "gen/deep/b.ps1"],
      'left out "PSPlanted" in 1 file(s) that match "gen/*.ps1", because "x"',
    ],
    [
      { glob: "**", rule: "PSOther", reason: "x" },
      [".hooks/a.ps1", "gen+/d.ps1", "gen/c.ps1", "gen/deep/b.ps1"],
      'left out "PSOther" in 0 file(s) that match "**", because "x"',
    ],
  ]) {
    const { status, lines } = analyzeWithExclusions(JSON.stringify([exclusion]), files);
    const found = lines
      .filter((line) => line.endsWith("[PSPlanted]"))
      .map((line) => line.split(":")[0].replaceAll("\\", "/"));
    assert.deepEqual(found.sort(), judged);
    assert.ok(lines.includes(`PSScriptAnalyzer: ${notice}`), lines.join("\n"));
    assert.equal(status, judged.length === 0 ? 0 : 1);
  }
});

test("a run whose files are all left out claims none of them is clean, and fails under -FailOnNoFiles", () => {
  const files = { "a.ps1": "violation\n", "broken.ps1": "function Get-A {\n" };
  const everything = JSON.stringify([{ glob: "**", reason: "x" }]);
  const leftOut = 'PSScriptAnalyzer: left out 3 file(s) that match "**", because "x"';

  const passing = analyzeWithExclusions(everything, files);
  assert.equal(passing.status, 0);
  assert.deepEqual(passing.lines, [
    leftOut,
    "No .ps1/.psm1/.psd1 files to analyze besides the settings.",
  ]);

  const failing = analyzeWithExclusions(everything, files, ["-FailOnNoFiles"]);
  assert.equal(failing.status, 1);
  assert.deepEqual(failing.lines, [leftOut]);
  assert.match(failing.stderr, /-FailOnNoFiles is set/u);
});

test("a run counts only the files that an exclusion leaves in", () => {
  const { status, lines } = analyzeWithExclusions(
    JSON.stringify([{ glob: "gen/**", reason: "generated" }]),
    { "a.ps1": "fine\n", "gen/b.ps1": "violation\n", "gen/c.ps1": "violation\n" },
  );
  assert.equal(status, 0);
  assert.equal(lines.at(-1), "PSScriptAnalyzer: clean across 2 file(s).");
});

test("an exclusion list that cannot be used stops the check", () => {
  for (const exclusions of [
    "not json",
    '[{"glob":"**"}]',
    '[{"glob":"**","reason":" "}]',
    '[{"glob":"**","rule":"","reason":"x"}]',
    '[{"glob":"**","rule":["PSPlanted"],"reason":"x"}]',
    '[{"glob":"**","rules":"PSPlanted","reason":"x"}]',
    '["**"]',
  ]) {
    const { status, stderr } = analyzeWithExclusions(exclusions, {
      "a.ps1": "fine\n",
    });
    assert.equal(status, 2, exclusions);
    assert.match(stderr, /exclusions cannot be used/u);
  }
});
