"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const actionDirectory = path.join(__dirname, "..", "actions", "psscriptanalyzer");
const settingsName = "PSScriptAnalyzerSettings.psd1";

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

module.exports = {
  actionDirectory,
  analyzeTracked,
  runPssa,
  settingsName,
  stubAnalyzerVersion,
  stubArgs,
};
