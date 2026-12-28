"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  actionDirectory,
  analyzeTracked,
  runPssa,
  settingsName,
  stubAnalyzerVersion,
  stubArgs,
} = require("./powershell-analysis-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const runner = fs.readFileSync(path.join(actionDirectory, "Invoke-Pssa.ps1"), "utf8");

test("findings name each file by its repository path and say what counts as a fix", () => {
  const { status, lines } = analyzeTracked({
    "a.ps1": "violation\n",
    "sub folder/a.ps1": "violation\n",
    "clean.psm1": "fine\n",
    "data.psd1": "violation\n",
  });
  assert.equal(status, 1);
  assert.deepEqual(lines, [
    "a.ps1:1:2 planted [PSPlanted]",
    "data.psd1:1:2 planted [PSPlanted]",
    `${path.join("sub folder", "a.ps1")}:1:2 planted [PSPlanted]`,
    "",
    "PSScriptAnalyzer: 3 finding(s) across 5 file(s).",
    "Fix the code at each location above. Excluding the file, suppressing the rule or changing the settings is not a fix.",
  ]);
});

for (const name of ["Deploy[1].ps1", "UPPER.PS1", "Mixed.Psm1", "Data.PSD1"]) {
  test(`a tracked script named ${name} is analyzed`, () => {
    const { status, lines } = analyzeTracked({ [name]: "violation\n" });
    assert.equal(status, 1);
    assert.equal(lines[0], `${name}:1:2 planted [PSPlanted]`);
  });
}

test("a script that does not parse is a finding, except for a module that is not installed", () => {
  const { status, lines } = analyzeTracked({
    "broken.ps1": "function Get-A {\n",
    "needs-module.ps1": "using module AbsentModule\n",
  });
  assert.equal(status, 1);
  assert.match(lines[0], /^broken\.ps1:1:\d+ .+ \[MissingEndCurlyBrace\]$/u);
  assert.ok(lines.includes("PSScriptAnalyzer: 1 finding(s) across 3 file(s)."));
});

test("a named folder is searched for all three PowerShell file types", () => {
  const { status, lines } = runPssa({
    files: {
      [settingsName]: "@{}\n",
      "sub/a.ps1": "violation\n",
      "sub/b.psd1": "violation\n",
      "sub/c.psm1": "violation\n",
      "sub/notes.md": "violation\n",
    },
    args: ["sub", ...stubArgs],
  });
  assert.equal(status, 1);
  assert.ok(lines.includes("PSScriptAnalyzer: 3 finding(s) across 3 file(s)."));
});

function copyRunnerBeside(metadata) {
  const directory = makeTemporaryDirectory("psscriptanalyzer-version-");
  const script = path.join(directory, "Invoke-Pssa.ps1");
  fs.writeFileSync(script, runner);
  fs.writeFileSync(path.join(directory, "action.yml"), metadata);
  return script;
}

test("every file after -File is analyzed, with the action's version and the settings of the current directory", () => {
  const metadata = fs.readFileSync(path.join(actionDirectory, "action.yml"), "utf8");
  const { default: pinned } = parseWorkflow(metadata).inputs["analyzer-version"];
  const { status, lines } = runPssa({
    files: {
      [settingsName]: "@{}\n",
      "a.ps1": "violation\n",
      "b.psd1": "violation\n",
      "unlisted.ps1": "violation\n",
    },
    args: ["a.ps1", "b.psd1"],
    script: copyRunnerBeside(
      metadata.replace(`default: ${pinned}`, `default: ${stubAnalyzerVersion}`),
    ),
  });
  assert.equal(status, 1);
  assert.deepEqual(lines.slice(0, 2), [
    "a.ps1:1:2 planted [PSPlanted]",
    "b.psd1:1:2 planted [PSPlanted]",
  ]);
  assert.ok(lines.includes("PSScriptAnalyzer: 2 finding(s) across 2 file(s)."));
});

test("a repository whose only PowerShell file is its settings passes without a scan", () => {
  const { status, lines } = analyzeTracked({ "README.md": "none\n" });
  assert.equal(status, 0);
  assert.deepEqual(lines, ["No .ps1/.psm1/.psd1 files to analyze besides the settings."]);
});

test("a script without a readable version beside it names the file", () => {
  const script = copyRunnerBeside(
    "inputs:\n  analyzer-version:\n    description: none\n  other:\n    default: 1.0.0\n",
  );
  const { status, stderr } = runPssa({ script });
  assert.equal(status, 2);
  assert.match(
    stderr,
    /action\.yml has no version at inputs\.analyzer-version\.default\. Restore that default/u,
  );
});

test("a missing analyzer warns and passes, or fails with the install command", () => {
  const files = { [settingsName]: "@{}\n", "a.ps1": "violation\n" };
  const lenient = runPssa({ files, args: ["-AnalyzerVersion", "9.9.9"] });
  assert.equal(lenient.status, 0);
  assert.match(lenient.lines[0], /9\.9\.9 not installed/u);

  const required = runPssa({
    files,
    args: ["-AnalyzerVersion", "9.9.9", "-RequireAnalyzer"],
  });
  assert.equal(required.status, 2);
  assert.match(
    required.stderr,
    /'Install-PSResource PSScriptAnalyzer -Version 9\.9\.9 -TrustRepository'\. Dropping -RequireAnalyzer is not a fix\./u,
  );
});

test("an engine error in some files leaves the other files analyzed and fails the run", () => {
  const { status, lines } = analyzeTracked({
    "a.ps1": "engine error\n",
    "b.ps1": "engine crash\n",
    "c.ps1": "violation\n",
  });
  assert.equal(status, 2);
  assert.deepEqual(lines.slice(0, 3), [
    "PSScriptAnalyzer error for a.ps1: planted engine error",
    "PSScriptAnalyzer error for b.ps1: planted engine crash",
    "c.ps1:1:2 planted [PSPlanted]",
  ]);
  assert.match(
    lines.at(-1),
    /^PSScriptAnalyzer failed on 2 of 4 file\(s\).*Excluding the file or turning a rule off is not a fix\.$/u,
  );
});

const rulePrintingAnalyzer = `function Invoke-ScriptAnalyzer {
    [CmdletBinding()]
    param([string]$Path, $Settings, [string[]]$ExcludeRule)
    $content = Get-Content -LiteralPath $Path -Raw
    $ruleset = $Settings -is [hashtable] ? $Settings : (Import-PowerShellDataFile -LiteralPath $Settings)
    $running = 'PSPlanted', 'PSReservedCmdletChar', 'PSProvideCommentHelp' |
        Where-Object { (-not $ruleset['IncludeRules'] -or $_ -in $ruleset.IncludeRules) -and $_ -notin $ExcludeRule }
    if ($content -match 'planted crash' -and 'PSReservedCmdletChar' -in $running) { throw 'planted engine crash' }
    if ($content -match 'planted error') { Write-Error 'planted engine error' }
    $running | ForEach-Object {
        [pscustomobject]@{ Line = 1; Column = 2; Message = "ran with $($running.Count - 1) other, limit $($ruleset.Rules.Limit)"; RuleName = $_ }
    }
}
`;

const analyzeModule = (content, includeRules = "") =>
  runPssa({
    files: {
      [settingsName]: `@{ Rules = @{ Limit = 7 }; ${includeRules} }\n`,
      "a.psm1": content,
    },
    args: ["a.psm1", ...stubArgs],
    module: rulePrintingAnalyzer,
  });

const exportingModule = "Export-ModuleMember -Function Get-A\n";

test("rules that read Export-ModuleMember run alone, once and with their settings, in a file that calls it", () => {
  assert.deepEqual(analyzeModule(exportingModule).lines.slice(0, 4), [
    "a.psm1:1:2 ran with 0 other, limit 7 [PSPlanted]",
    "a.psm1:1:2 ran with 0 other, limit 7 [PSReservedCmdletChar]",
    "a.psm1:1:2 ran with 0 other, limit 7 [PSProvideCommentHelp]",
    "",
  ]);
  assert.deepEqual(analyzeModule("Get-A\n").lines.slice(0, 4), [
    "a.psm1:1:2 ran with 2 other, limit 7 [PSPlanted]",
    "a.psm1:1:2 ran with 2 other, limit 7 [PSReservedCmdletChar]",
    "a.psm1:1:2 ran with 2 other, limit 7 [PSProvideCommentHelp]",
    "",
  ]);
});

test("a rule that the settings do not include stays out of a file that calls Export-ModuleMember", () => {
  const { lines } = analyzeModule(
    exportingModule,
    "IncludeRules = @('PSPlanted', 'PSProvideCommentHelp')",
  );
  assert.deepEqual(lines.slice(0, 3), [
    "a.psm1:1:2 ran with 0 other, limit 7 [PSPlanted]",
    "a.psm1:1:2 ran with 0 other, limit 7 [PSProvideCommentHelp]",
    "",
  ]);
});

test("a crash of a rule that runs alone fails the file and keeps the findings of the other rules", () => {
  const { status, lines } = analyzeModule(`${exportingModule}# planted crash\n`);
  assert.equal(status, 2);
  assert.deepEqual(lines.slice(0, 4), [
    "PSScriptAnalyzer error for a.psm1: planted engine crash",
    "a.psm1:1:2 ran with 0 other, limit 7 [PSPlanted]",
    "a.psm1:1:2 ran with 0 other, limit 7 [PSProvideCommentHelp]",
    "",
  ]);
});

test("an engine error that every rule run repeats is printed once", () => {
  const { status, lines } = analyzeModule(`${exportingModule}# planted error\n`);
  assert.equal(status, 2);
  assert.equal(lines.filter((line) => line.endsWith("planted engine error")).length, 1);
});

for (const { name, run, status, message } of [
  {
    name: "a folder outside Git",
    run: { isRepository: false },
    status: 2,
    message:
      /git ls-files failed\. Run this inside a Git checkout, or name the files after the script, without -Path\./u,
  },
  {
    name: "a path that does not exist",
    run: { args: ["absent.ps1"] },
    status: 2,
    message:
      /Path not found: absent\.ps1\. Correct it\. Name several files after the script as separate arguments, without -Path\./u,
  },
  {
    name: "no matching file under -FailOnNoFiles",
    run: { args: ["-FailOnNoFiles"] },
    status: 1,
    message:
      /-FailOnNoFiles is set\. Correct the paths, -ExcludePath or -Exclusion\. Dropping -FailOnNoFiles is not a fix while the repository has PowerShell files\./u,
  },
  {
    name: "a module that does not import",
    run: { files: { "a.ps1": "fine\n" }, module: "throw 'planted'\n" },
    status: 2,
    message:
      /Import-Module failed: .*Reinstall the analyzer with 'Install-PSResource PSScriptAnalyzer -Version 0\.0\.1 -TrustRepository -Reinstall'\./su,
  },
  {
    name: "settings that are not PowerShell data",
    run: { files: { [settingsName]: "@{ Rules =\n" } },
    status: 2,
    message: /Settings file .* cannot be read: .*Correct the file\./su,
  },
  {
    name: "a current directory without settings",
    run: { settingsFile: {} },
    status: 2,
    message:
      /Settings file not found: .*PSScriptAnalyzerSettings\.psd1\. Run from the repository root, or pass the ruleset with -Settings\./u,
  },
]) {
  test(`${name} fails and names the fix`, () => {
    const { files, args = [], settingsFile, ...options } = run;
    const result = runPssa({
      ...options,
      files: { ...(settingsFile ?? { [settingsName]: "@{}\n" }), ...files },
      args: [...stubArgs, ...args],
    });
    assert.equal(result.status, status);
    assert.match(result.stderr, message);
  });
}

test("PowerShell analysis imports only the exact reviewed analyzer version", () => {
  assert.match(runner, /Where-Object \{ \$_\.Version -eq \[version\]\$AnalyzerVersion \}/u);
  assert.match(runner, /Import-Module PSScriptAnalyzer -RequiredVersion \$AnalyzerVersion/u);
  assert.doesNotMatch(runner, /-MinimumVersion|-ge \[version\]\$AnalyzerVersion/u);
});
