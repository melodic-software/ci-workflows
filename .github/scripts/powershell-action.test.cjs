"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const root = path.join(__dirname, "..", "..");
const actionDirectory = path.join(
  root,
  ".github",
  "actions",
  "psscriptanalyzer",
);
const runner = fs.readFileSync(
  path.join(actionDirectory, "Invoke-Pssa.ps1"),
  "utf8",
);
const settingsName = "PSScriptAnalyzerSettings.psd1";
const settings = fs.readFileSync(path.join(root, settingsName), "utf8");

test("the action downloads standards only when the default settings file is absent", () => {
  const { inputs, runs } = parseWorkflow(
    fs.readFileSync(path.join(actionDirectory, "action.yml"), "utf8"),
  );
  const download = runs.steps.find(({ id }) => id === "standards");
  const analyze = runs.steps.find(({ name }) => name === "Analyze");
  assert.equal(inputs.settings.default, settingsName);
  assert.equal(
    download.if,
    `\${{ inputs.settings == '${settingsName}' && hashFiles(inputs.settings) == '' }}`,
  );
  assert.equal(download.uses, "$/.github/actions/download-standards");
  assert.equal(download.with.ref, `\${{ inputs.standards-ref }}`);
  assert.ok(runs.steps.indexOf(download) < runs.steps.indexOf(analyze));
  assert.equal(analyze.env.STANDARDS, `\${{ steps.standards.outputs.path }}`);
  assert.equal(analyze.env.SETTINGS, `\${{ inputs.settings }}`);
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
  fs.copyFileSync(
    path.join(actionDirectory, "Run-Pssa.ps1"),
    at("action", "Run-Pssa.ps1"),
  );
  fs.writeFileSync(
    at("action", "Invoke-Pssa.ps1"),
    "param($Path, $Settings, $ExcludePath, $FailOnNoFiles, $AnalyzerVersion)\nWrite-Output $Settings\nexit 0\n",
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
        STANDARDS: "",
        ...env?.(at),
      },
    },
  );
  return { at, status, output: stdout.trim() };
}

test("a repository with its own settings is analyzed with them", () => {
  const { status, output } = analyze({ callerFiles: [settingsName] });
  assert.deepEqual({ status, output }, { status: 0, output: settingsName });
});

test("a repository without settings is analyzed with the downloaded standards settings", () => {
  const { at, status, output } = analyze({
    standardsFiles: [settingsName],
    env: (at) => ({ STANDARDS: at("standards") }),
  });
  assert.deepEqual(
    { status, output },
    { status: 0, output: at("standards", settingsName) },
  );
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

test("PowerShell analysis is single-pass and fails closed on analyzer errors", () => {
  assert.equal(runner.match(/Invoke-ScriptAnalyzer @params/gu)?.length, 1);
  assert.match(runner, /ErrorVariable\s*=\s*'analysisErrors'/u);
  assert.match(runner, /if \(\$analysisErrors\)[\s\S]*?exit 2/u);
  assert.doesNotMatch(runner, /\$maxAttempts|RULE_ERROR|exit 3/u);
  assert.doesNotMatch(runner, /pwsh\s+-NoProfile/u);
});

test("PowerShell analysis imports only the exact reviewed analyzer version", () => {
  assert.match(
    runner,
    /Where-Object \{ \$_\.Version -eq \[version\]\$AnalyzerVersion \}/u,
  );
  assert.match(
    runner,
    /Import-Module PSScriptAnalyzer -RequiredVersion \$AnalyzerVersion/u,
  );
  assert.doesNotMatch(
    runner,
    /-MinimumVersion|-ge \[version\]\$AnalyzerVersion/u,
  );
});

test("the unstable casing rule stays disabled while upstream issue 1708 is open", () => {
  assert.doesNotMatch(settings, /PSUseCorrectCasing/u);
  assert.match(runner, /Upstream issue #1708/u);
});
