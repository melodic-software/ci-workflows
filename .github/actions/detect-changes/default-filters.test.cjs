"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const adapterPatterns = Promise.all([
  import("../check-static-analysis/tools/git-snapshots.mjs"),
  import("../check-static-analysis/tools/biome.mjs"),
]).then((modules) => Object.assign({}, ...modules));
const resolver = import("../resolve-run-checks-options/resolve.ts");

const JS_FILES = ["cjs", "cts", "js", "jsx", "mjs", "mts", "ts", "tsx"].map(
  (extension) => `src/app.${extension}`,
);
const FILES_CHECKED = {
  biome: [
    "BIOME_PATTERN",
    [
      ...JS_FILES,
      "src/app.css",
      "src/app.htm",
      "src/app.html",
      "src/App.HTML",
      "src/App.TS",
      "package.json",
      "tsconfig.jsonc",
      "a.yml",
      "b/c.yaml",
    ],
  ],
  knip: ["JS_TS_PATTERN", JS_FILES],
  "ast-grep": [
    "AST_GREP_PATTERN",
    [...JS_FILES, "a.py", "a.pyi", "a.go", "a.cs", "a.sh", "a.bash"],
  ],
  ruff: ["RUFF_PATTERN", ["tool.py", "tool.pyi", "tool.ipynb"]],
  ty: ["TY_PATTERN", ["tool.py", "tool.pyi"]],
  golangci: ["GO_PATTERN", ["cmd/main.go"]],
  yamllint: ["YAML_PATTERN", ["a.yml", "b/c.yaml"]],
  tombi: ["TOML_PATTERN", ["pyproject.toml"]],
  gdscript: ["GDSCRIPT_PATTERN", ["scripts/player.gd"]],
  sqruff: ["SQL_PATTERN", ["db/query.sql"]],
  jq: ["JQ_PATTERN", ["scripts/lib/rows.jq"]],
  gltf: ["GLTF_PATTERN", ["models/lamp.glb", "models/lamp.gltf"]],
  hadolint: [
    "DOCKERFILE_PATTERN",
    ["Dockerfile", "app/Dockerfile.dev", "app/web.Dockerfile", "app/web.dockerfile"],
  ],
  "osv-scanner": [
    "LOCKFILE_PATTERN",
    [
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
  ],
};

const FILES_READ_BY_OTHER_CHECKS = {
  ty: ["requirements.txt", "tool/requirements.txt"],
  golangci: ["go.mod", "tools/go.sum"],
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

test("a change to any kind of file a static-analysis check scans runs that check", async () => {
  const patterns = await adapterPatterns;
  const kinds = Object.entries(FILES_CHECKED);
  const everyFile = new Set(kinds.flatMap(([, [, files]]) => files));
  const resultsOf = new Map([...everyFile].map((file) => [file, relevantChecks(file)]));
  for (const [check, [patternName, files]] of kinds) {
    for (const file of files) {
      assert.match(file, patterns[patternName], check);
      assert.equal(resultsOf.get(file)[check], "true", `${check}: ${file}`);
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
