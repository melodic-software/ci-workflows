"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { actionDirectory, settingsName } = require("./powershell-analysis-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

test("the action downloads standards before every analysis, and runs the custom rules only once", () => {
  const { inputs, runs } = parseWorkflow(
    fs.readFileSync(path.join(actionDirectory, "action.yml"), "utf8"),
  );
  const steps = flattenSteps(runs.steps);
  const download = steps.find(({ id }) => id === "standards");
  const analyses = steps.filter(({ run }) => run?.includes("Run-Pssa.ps1"));
  assert.equal(inputs.settings.default, settingsName);
  assert.equal(download.if, undefined);
  assert.equal(download.uses, "$/.github/actions/download-standards");
  assert.equal(download.with.ref, `\${{ inputs.standards-ref }}`);
  assert.equal(analyses.length, 2);
  for (const analyze of analyses) {
    assert.ok(steps.indexOf(download) < steps.indexOf(analyze));
    assert.equal(analyze.env.STANDARDS, `\${{ steps.standards.outputs.path }}`);
  }
  const [onBase, { env }] = analyses;
  assert.equal(onBase.env.CUSTOM_RULES, undefined);
  assert.equal(
    env.CUSTOM_RULES,
    `\${{ steps.standards.outputs.path }}/components/psscriptanalyzer/rules`,
  );
  assert.equal(env.BASE_REF, `\${{ github.base_ref || github.event.merge_group.base_ref }}`);
  assert.equal(env.SETTINGS, `\${{ inputs.settings }}`);
});

function analyze({ callerFiles = [], standardsFiles = [], env }) {
  const directory = makeTemporaryDirectory("psscriptanalyzer-action-");
  const at = (...parts) => path.join(directory, ...parts);
  for (const [name, files] of Object.entries({
    action: [],
    caller: callerFiles,
    standards: standardsFiles,
  })) {
    fs.mkdirSync(at(name));
    for (const file of files) fs.writeFileSync(at(name, file), "@{}\n");
  }
  fs.copyFileSync(path.join(actionDirectory, "Run-Pssa.ps1"), at("action", "Run-Pssa.ps1"));
  fs.writeFileSync(
    at("action", "Invoke-Pssa.ps1"),
    "param($Path, $Settings, $CustomRuleFolder, $CustomRuleBase, $ExcludePath, $Exclusion, $FailOnNoFiles, $AnalyzerVersion)\nWrite-Output $Settings $CustomRuleFolder $CustomRuleBase\nexit 0\n",
  );
  const { status, stdout } = spawnSync(
    "pwsh",
    ["-NoProfile", "-File", at("action", "Run-Pssa.ps1")],
    {
      cwd: at("caller"),
      encoding: "utf8",
      env: {
        ...process.env,
        SETTINGS: settingsName,
        STANDARDS: at("standards"),
        BASE_REF: "",
        ...env?.(at),
      },
    },
  );
  const [output, ruleFolder, ruleBase] = stdout.trim().split(/\r?\n/u);
  return { at, status, output, ruleFolder, ruleBase };
}

test("a repository with its own settings is analyzed with them and the custom rules of standards", () => {
  const { status, output, ruleFolder } = analyze({
    callerFiles: [settingsName],
    standardsFiles: [settingsName],
    env: () => ({ CUSTOM_RULES: "rules" }),
  });
  assert.deepEqual({ status, output }, { status: 0, output: settingsName });
  assert.equal(ruleFolder, "rules");
});

test("the custom rules are compared with the base branch of a pull request or merge group", () => {
  for (const baseRef of ["main", "refs/heads/main"]) {
    const { ruleBase } = analyze({
      callerFiles: [settingsName],
      env: () => ({ BASE_REF: baseRef, CUSTOM_RULES: "rules" }),
    });
    assert.equal(ruleBase, "refs/remotes/origin/main");
  }
});

test("a repository without settings is analyzed with the downloaded standards settings", () => {
  const { at, status, output } = analyze({ standardsFiles: [settingsName] });
  assert.deepEqual({ status, output }, { status: 0, output: at("standards", settingsName) });
});

test("a missing custom settings path fails and names the fix", () => {
  const { status, output } = analyze({
    callerFiles: [settingsName],
    env: () => ({ SETTINGS: "custom.psd1" }),
  });
  assert.equal(status, 2);
  assert.match(output, /^::error::.*not found: custom\.psd1\./u);
  assert.match(output, /Correct the path .* or remove that input/u);
  assert.match(output, /Turning the check off is not a fix\.$/u);
});

test("a standards commit without the settings file fails and names the fix", () => {
  const { status, output } = analyze({});
  assert.equal(status, 2);
  assert.match(
    output,
    /^::error::.*repository has no PSScriptAnalyzerSettings\.psd1, and melodic-software\/standards at standards has none either\./u,
  );
  assert.match(output, /Restore the file .* `standards-ref` input/u);
  assert.doesNotMatch(output, /`settings` input/u);
  assert.match(output, /Turning the check off is not a fix\.$/u);
});
