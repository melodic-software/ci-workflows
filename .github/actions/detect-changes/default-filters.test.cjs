"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const resolver = import("../resolve-run-checks-options/resolve.ts");

const JS_FILES = ["cjs", "cts", "js", "jsx", "mjs", "mts", "ts", "tsx"].map(
  (extension) => `src/app.${extension}`,
);
const FILES_CHECKED = {
  biome: [
    ...JS_FILES,
    "src/app.css",
    "src/app.htm",
    "src/app.html",
    "src/App.HTML",
    "src/icon.svg",
    "src/App.TS",
    "package.json",
    "tsconfig.jsonc",
    "demo.code-workspace",
    "a.yml",
    "b/c.yaml",
  ],
  knip: JS_FILES,
  "ast-grep": [
    ...JS_FILES,
    "a.py",
    "a.pyi",
    "a.go",
    "a.cs",
    "a.sh",
    "a.bash",
    "a.lua",
    ".github/workflows/x.yml",
    ".github/actions/x/action.yaml",
  ],
  ruff: ["tool.py", "tool.pyi", "tool.ipynb"],
  complexipy: ["tool.py"],
  ty: ["tool.py", "tool.pyi"],
  golangci: ["cmd/main.go"],
  yamllint: ["a.yml", "b/c.yaml", "setup/machine.winget"],
  tombi: ["pyproject.toml"],
  gdscript: ["scripts/player.gd"],
  sqruff: ["db/query.sql"],
  jq: ["scripts/lib/rows.jq", "data/records.jsonl"],
  gltf: ["models/lamp.glb", "models/lamp.gltf"],
  hadolint: ["Dockerfile", "app/Dockerfile.dev", "app/web.Dockerfile", "app/web.dockerfile"],
  "osv-scanner": [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "go.mod",
    "go.sum",
    "uv.lock",
    "poetry.lock",
    "requirements-dev.txt",
    "src/packages.lock.json",
    "Cargo.lock",
    "Gemfile.lock",
    "composer.lock",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
  ],
};

const FILES_READ_BY_OTHER_CHECKS = {
  ty: ["requirements.txt", "tool/requirements.txt"],
  golangci: ["go.mod", "tools/go.sum"],
  knip: ["src/app.css", "src/app.html", "src/icon.svg"],
  gltf: ["bin", "png", "jpg", "jpeg", "webp", "ktx2"].map(
    (extension) => `models/lamp.${extension}`,
  ),
  "dotnet-format": ["src/App.cs", "src/App.csproj", "NuGet.Config"],
  psscriptanalyzer: ["a.ps1", "lib/a.psm1", "lib/a.PSD1"],
  actionlint: [".github/workflows/x.yml", ".github/actions/x/action.yml"],
  markdown: ["README.md", "README.MD", "docs/a.markdown"],
};

const WHOLE_TREE_CHECKS = [
  "comment-lint",
  "max-file-lines",
  "policy-ratchets",
  "typos",
  "gitleaks",
  "editorconfig",
  "exec-bit",
  "eol-renormalize",
  "machine-specific-paths",
  "comment-hygiene",
  "shellcheck",
  "shfmt",
  "lychee-offline",
];

function expandPattern(pattern) {
  const [group, alternatives] = /\(([^()]*)\)/u.exec(pattern) ?? [];
  if (group !== undefined) {
    return alternatives.split("|").flatMap((text) => expandPattern(pattern.replace(group, text)));
  }
  const [optional] = /.\?/u.exec(pattern) ?? [];
  if (optional !== undefined) {
    return [optional[0], ""].flatMap((text) => expandPattern(pattern.replace(optional, text)));
  }
  const file = pattern.replaceAll("[^/]+", "x").replaceAll(/[\\^$]/gu, "");
  return [file.replace(/^\//u, "nested/")];
}

function listAuditedFiles() {
  const script = path.join(__dirname, "..", "zizmor", "collected-files.sh");
  const patterns = fs.readFileSync(script, "utf8").matchAll(/^\s*kinds='(.*)'$/gmu);
  const files = [...patterns].flatMap(([, pattern]) => {
    const samples = expandPattern(`(${pattern})`);
    for (const sample of samples) assert.match(sample, new RegExp(pattern, "u"));
    return samples;
  });
  return new Set(files);
}

function relevantChecks(changedFile) {
  const directory = makeTemporaryDirectory("default-filters-");
  const list = path.join(directory, "files.txt");
  const output = path.join(directory, "output.txt");
  fs.writeFileSync(list, `${changedFile}\n`);
  execFileSync("bash", [path.join(__dirname, "match.sh")], {
    env: {
      PATH: process.env.PATH,
      EVENT_NAME: "pull_request",
      DEFAULTS: "run-checks",
      FILES_LIST_PATH: list,
      GITHUB_OUTPUT: output,
    },
  });
  const results = /^results=(.*)$/mu.exec(fs.readFileSync(output, "utf8"));
  return JSON.parse(results[1]);
}

test("a change to any kind of file a static-analysis tool scans runs that tool", async () => {
  const { STATIC_ANALYSIS_TOOL_REGISTRY } = await import("#automation-core/types");
  const resultsOf = new Map(
    [...new Set(Object.values(FILES_CHECKED).flat())].map((file) => [file, relevantChecks(file)]),
  );
  for (const [tool, { files: pattern }] of Object.entries(STATIC_ANALYSIS_TOOL_REGISTRY)) {
    assert.ok(
      FILES_CHECKED[tool],
      `FILES_CHECKED has no file for ${tool}. Fix: add one of each kind that it scans.`,
    );
    for (const file of FILES_CHECKED[tool]) {
      assert.match(file, pattern, tool);
      assert.equal(resultsOf.get(file)[tool], "true", `${tool}: ${file}`);
    }
  }
});

test("a change to any other kind of file a check reads runs that check", () => {
  for (const [check, files] of Object.entries(FILES_READ_BY_OTHER_CHECKS)) {
    for (const file of files) {
      assert.equal(relevantChecks(file)[check], "true", `${check}: ${file}`);
    }
  }
});

for (const file of ["shared-files.json", "tools/lib/shared-files.json"]) {
  test(`${file} alone runs the checks that resolve imports or types across files`, () => {
    const results = relevantChecks(file);
    const checks = ["biome", "knip", "ty", "golangci", "dotnet-format"];
    assert.deepEqual(
      checks.filter((check) => results[check] !== "true"),
      [],
    );
  });
}

test("a change to any file that the workflow audit reads runs that audit", () => {
  const files = listAuditedFiles();
  assert.ok(files.has(".pre-commit-config.yaml"));
  assert.ok(files.has("nested/action.yaml"));
  for (const file of files) {
    assert.equal(relevantChecks(file).zizmor, "true", file);
  }
});

test("each default group names a check that can be skipped", async () => {
  const { REPO_CODE_CHECKS } = await resolver;
  const coreJobChecks = ["actionlint", "zizmor", "osv-scanner"];
  for (const group of Object.keys(relevantChecks("LICENSE"))) {
    assert.ok([...REPO_CODE_CHECKS, ...coreJobChecks].includes(group), group);
    assert.ok(!WHOLE_TREE_CHECKS.includes(group), group);
  }
});

test("a change that no check reads skips every default group", () => {
  assert.deepEqual([...new Set(Object.values(relevantChecks("LICENSE")))], ["false"]);
});
