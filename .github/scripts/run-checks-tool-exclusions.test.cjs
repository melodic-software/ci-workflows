"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  changedOutput,
  resolveChange,
  runChecks,
  settings,
  staticAnalysis,
} = require("./run-checks-settings-fixtures.cjs");

const toolExclusions = (entries, tool = "yamllint") => ({
  "automation.json": settings({
    staticAnalysis: { tools: { [tool]: { exclude: entries } } },
  }),
});
const template = { glob: "template.yaml", reason: "a Go template" };

const GENERATED = "outside-limit: a generated file: https://example.invalid/why";

async function yamllintExclusions(baseFiles, headFiles) {
  const { outputs } = await resolveChange(baseFiles, headFiles);
  return JSON.parse(staticAnalysis(outputs)["yamllint-exclude"] ?? "[]");
}

test("an exclusion of one rule applies when the base lists that rule or the whole files", async () => {
  const forRule = (rule) => ({ glob: "**", rule, reason: GENERATED });
  const wholeFiles = { glob: "**", reason: "all" };
  for (const [base, head, effective] of [
    [[forRule("a")], [forRule("a"), forRule("b")], [forRule("a")]],
    [[wholeFiles], [forRule("a")], [forRule("a")]],
    [[forRule("a")], [wholeFiles], []],
    [[], [forRule("a")], []],
  ]) {
    assert.deepEqual(
      await yamllintExclusions(toolExclusions(base), toolExclusions(head)),
      effective,
    );
  }
});

test("the exclusions of the PowerShell check follow the same rule", async () => {
  const known = { glob: "**", rule: "PSKnown", reason: GENERATED };
  const added = { ...known, rule: "PSAdded" };
  const exclusions = (entries) => ({
    "a.ps1": "",
    ...toolExclusions(entries, "psscriptanalyzer"),
  });
  assert.deepEqual(
    JSON.parse(
      await changedOutput(
        "psscriptanalyzer-exclude",
        exclusions([known]),
        exclusions([known, added]),
      ),
    ),
    [known],
  );
});

test("a tool exclusion applies when both sides list its glob", async () => {
  const both = toolExclusions([template, { glob: "**", reason: "all" }]);
  const reworded = { ...template, reason: "rendered by chezmoi" };
  for (const [base, head, effective] of [
    [[template], both, [template]],
    [[template], toolExclusions([reworded]), [reworded]],
    [[template], toolExclusions([]), []],
    [[template], runChecks({}), []],
    [[], toolExclusions([template]), []],
  ]) {
    assert.deepEqual(await yamllintExclusions(toolExclusions(base), head), effective);
  }
});

test("a tool exclusion that a change adds is named as waiting for the merge", async () => {
  const { keptFromBase } = await resolveChange(runChecks({}), toolExclusions([template]));
  assert.deepEqual(keptFromBase, [
    `yamllint-exclude is "", not [{"glob":"template.yaml","reason":"a Go template"}]`,
  ]);
});

test("a base without automation.json takes the change's tool exclusions, an invalid base takes none", async () => {
  const head = toolExclusions([template]);
  assert.deepEqual(await yamllintExclusions({ "README.md": "" }, head), [template]);
  assert.deepEqual(await yamllintExclusions({ "automation.json": "{" }, head), []);
});

test("a base without automation.json takes no exclusion of one rule and none of the PowerShell check", async () => {
  const oneRule = { glob: "**", rule: "a", reason: GENERATED };
  assert.deepEqual(
    await yamllintExclusions({ "README.md": "" }, toolExclusions([template, oneRule])),
    [template],
  );
  assert.equal(
    await changedOutput(
      "psscriptanalyzer-exclude",
      { "a.ps1": "" },
      toolExclusions([template], "psscriptanalyzer"),
    ),
    "",
  );
});

test("a tool exclusion without a reason stops the run, in the change and in options-json", async () => {
  for (const exclusion of [
    { glob: "template.yaml" },
    { glob: "template.yaml", reason: "  " },
    { glob: " ", reason: "a Go template" },
    { ...template, note: "x" },
    "template.yaml",
  ]) {
    await assert.rejects(
      resolveChange(runChecks({}), toolExclusions([exclusion])),
      /^ConfigValidationError: automation\.json checks\.staticAnalysis\.tools\.yamllint\.exclude\[0\]: .*Fix: .*Not a fix: /u,
    );
    await assert.rejects(
      resolveChange({}, runChecks({}), {
        optionsJson: JSON.stringify({ "yamllint-exclude": [exclusion] }),
      }),
      /options-json "yamllint-exclude"\[0\]: /u,
    );
  }
});
