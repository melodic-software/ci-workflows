"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const root = path.join(__dirname, "..", "..");
const actionDirectory = path.join(root, ".github", "actions", "psscriptanalyzer");
const runner = fs.readFileSync(path.join(actionDirectory, "Invoke-Pssa.ps1"), "utf8");
const settingsName = "PSScriptAnalyzerSettings.psd1";
const settings = fs.readFileSync(path.join(root, settingsName), "utf8");

test("the action downloads standards before every analysis, and runs the custom rules only once", () => {
  const { inputs, runs } = parseWorkflow(
    fs.readFileSync(path.join(actionDirectory, "action.yml"), "utf8"),
  );
  const download = runs.steps.find(({ id }) => id === "standards");
  const analyses = runs.steps.filter(({ run }) => run?.includes("Run-Pssa.ps1"));
  assert.equal(inputs.settings.default, settingsName);
  assert.equal(download.if, undefined);
  assert.equal(download.uses, "$/.github/actions/download-standards");
  assert.equal(download.with.ref, `\${{ inputs.standards-ref }}`);
  assert.equal(analyses.length, 2);
  for (const analyze of analyses) {
    assert.ok(runs.steps.indexOf(download) < runs.steps.indexOf(analyze));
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
  const { at, status, output } = analyze({
    standardsFiles: [settingsName],
  });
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

const stubAnalyzerVersion = "0.0.1";
const stubAnalyzer = `function Invoke-ScriptAnalyzer {
    [CmdletBinding()]
    param([string]$Path, $Settings, [string[]]$CustomRulePath)
    $content = Get-Item -Path $Path | Get-Content -Raw
    if ($CustomRulePath) {
        foreach ($rule in $CustomRulePath | Split-Path -Leaf) {
            [regex]::Matches($content, 'negated') |
                ForEach-Object { [pscustomobject]@{ Line = 1; Column = $_.Index + 1; Message = 'custom'; RuleName = $rule } }
        }
        return
    }
    if ($content -match 'engine error') { Write-Error 'planted engine error' }
    if ($content -match 'engine crash') { throw 'planted engine crash' }
    Get-Item -Path $Path | Where-Object { $content -match 'violation' } |
        ForEach-Object { [pscustomobject]@{ ScriptName = $_.Name; Line = 1; Column = 2; Message = 'planted'; RuleName = 'PSPlanted' } }
}
`;

function commitThenChange(repository, { rename, edit, links }) {
  const git = (...args) =>
    assert.equal(
      spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd: repository,
      }).status,
      0,
    );
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  git("branch", "-M", "main");
  git("checkout", "-q", "-b", "change");
  if (rename.length > 0) git("mv", ...rename);
  for (const [name, content] of Object.entries(edit)) {
    fs.writeFileSync(path.join(repository, name), content);
  }
  for (const [link, target] of Object.entries(links)) {
    fs.symlinkSync(target, path.join(repository, link));
  }
  git("add", ".");
}

function runPssa({
  files = {},
  args = [],
  module = stubAnalyzer,
  script = path.join(actionDirectory, "Invoke-Pssa.ps1"),
  isRepository = true,
  change,
}) {
  const directory = makeTemporaryDirectory("psscriptanalyzer-tracked-");
  const modules = path.join(directory, "modules");
  const stub = path.join(modules, "PSScriptAnalyzer", stubAnalyzerVersion);
  const repository = path.join(directory, "repository");
  fs.mkdirSync(stub, { recursive: true });
  fs.writeFileSync(path.join(stub, "PSScriptAnalyzer.psm1"), module);
  fs.writeFileSync(
    path.join(stub, "PSScriptAnalyzer.psd1"),
    `@{ ModuleVersion = '${stubAnalyzerVersion}'; RootModule = 'PSScriptAnalyzer.psm1'; FunctionsToExport = 'Invoke-ScriptAnalyzer' }\n`,
  );
  fs.mkdirSync(repository);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(repository, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  if (isRepository) {
    for (const gitArgs of [
      ["init", "-q"],
      ["add", "."],
    ]) {
      assert.equal(spawnSync("git", gitArgs, { cwd: repository }).status, 0);
    }
  }
  if (change) commitThenChange(repository, change);
  const { status, stdout, stderr } = spawnSync("pwsh", ["-NoProfile", "-File", script, ...args], {
    cwd: repository,
    encoding: "utf8",
    env: { ...process.env, PSModulePath: modules, NO_COLOR: "1" },
  });
  return { status, lines: stdout.trim().split(/\r?\n/u), stderr };
}

const stubArgs = ["-AnalyzerVersion", stubAnalyzerVersion];

const analyzeTracked = (files) =>
  runPssa({
    files: { [settingsName]: "@{}\n", ...files },
    args: ["-Settings", settingsName, ...stubArgs],
  });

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

test("PowerShell analysis has no retry", () => {
  assert.equal(runner.match(/Invoke-ScriptAnalyzer @params/gu)?.length, 1);
  assert.doesNotMatch(runner, /\$maxAttempts|RULE_ERROR|exit 3/u);
  assert.doesNotMatch(runner, /pwsh\s+-NoProfile/u);
});

test("PowerShell analysis imports only the exact reviewed analyzer version", () => {
  assert.match(runner, /Where-Object \{ \$_\.Version -eq \[version\]\$AnalyzerVersion \}/u);
  assert.match(runner, /Import-Module PSScriptAnalyzer -RequiredVersion \$AnalyzerVersion/u);
  assert.doesNotMatch(runner, /-MinimumVersion|-ge \[version\]\$AnalyzerVersion/u);
});

test("the unstable casing rule stays disabled while upstream issue 1708 is open", () => {
  assert.doesNotMatch(settings, /PSUseCorrectCasing/u);
  assert.match(runner, /Upstream issue #1708/u);
});
