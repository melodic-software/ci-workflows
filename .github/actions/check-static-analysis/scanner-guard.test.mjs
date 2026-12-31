import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/types";

import { writeBiomeStandards } from "./biome-fixture.mjs";
import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { createRepoSnapshot, listChanges } from "./tools/git-snapshots.mjs";

const RUN_SCRIPT = path.join(import.meta.dirname, "run.mjs");

const FAILING_RUNS = {
  "osv-scanner": '{"results":[]}',
  biome: '{"diagnostics":[]}',
  ruff: "[]",
  complexipy: "[]",
  knip: '{"issues":[]}',
  "ast-grep": "[]",
  golangci: '{"Issues":[]}',
  ty: "",
  hadolint: "[]",
  yamllint: "",
  tombi: "",
  gdscript: "[]",
  sqruff: "{}",
  jq: "",
};

const FAILING_EXIT_CODES = { jq: 3 };
const exitCodeOf = (tool) => FAILING_EXIT_CODES[tool] ?? 1;

let repo;
let fakeBin = "";
let standardsDir = "";
let env;

before(() => {
  repo = initFixtureRepo({
    ".golangci.yml": "version: '2'\n",
    ".yamllint.yaml": "rules: {}\n",
    Dockerfile: "FROM scratch\n",
    "app.py": "VALUE = 1\n",
    "go.mod": "module example.com/demo\n",
    "index.mjs": "export const value = 1;\n",
    "knip.json": "{}\n",
    "main.go": "package main\n",
    "package.json": '{"name":"guard-fixture","type":"module"}\n',
    "query.sql": "SELECT 1;\n",
    "program.jq": ".\n",
    "lamp.gltf": '{"asset":{"version":"2.0"}}\n',
    "player.gd": "extends Node\n",
    "settings.toml": "value = 1\n",
  });
  writeFiles(repo.dir, { "app.py": "VALUE = 2\n" });
  standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-guard-std-"));
  writeFiles(standardsDir, {
    ".hadolint.yaml": "",
    ".yamllint.yaml": "",
    "components/ast-grep/sgconfig.yaml": "",
    "components/complexipy/complexipy.toml": "",
    "components/go-analysis/golangci-complexity.yml": "version: '2'\n",
    "components/lefthook/sqruff.cfg": "",
    "components/ty/ty.toml": "",
  });
  writeBiomeStandards(standardsDir);
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-guard-bin-"));
  for (const [tool, stdout] of Object.entries(FAILING_RUNS)) {
    writePinnedTool(
      fakeBin,
      tool,
      `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in --output-file=*) printf '%s' '${stdout}' >"\${arg#--output-file=}" ;; esac
done
printf '%s' '${stdout}'
echo 'new failure format' >&2
exit ${exitCodeOf(tool)}
`,
    );
  }
  writePinnedTool(
    fakeBin,
    "npm",
    `#!/usr/bin/env bash
[[ "$1 $2" == "install --prefix" ]] || exit 2
package="$3/node_modules/gltf-validator"
mkdir -p "$package"
echo 'console.error("new failure format"); process.exit(1);' >"$package/index.js"
`,
  );
  env = {
    ...repo.gitEnv,
    AUTOMATION_SA_TOOLS_CACHE_DIR: path.join(fakeBin, "npm-tools"),
    PATH: `${fakeBin}:${repo.gitEnv.PATH || ""}`,
  };
});

after(() => {
  fs.rmSync(repo.dir, { recursive: true, force: true });
  fs.rmSync(standardsDir, { recursive: true, force: true });
  fs.rmSync(fakeBin, { recursive: true, force: true });
});

const checkWith = (tool, toolEnv) =>
  runStaticAnalysisCheck({
    tool,
    rootDir: repo.dir,
    mode: "enforcing",
    standardsDir,
    env: toolEnv,
  });

for (const tool of STATIC_ANALYSIS_TOOLS) {
  test(`${tool} fails when it exits non-zero and reports nothing readable`, () => {
    assert.throws(
      () => checkWith(tool, env),
      new RegExp(
        `^Error: ${tool} exited ${exitCodeOf(tool)} without parseable findings: new failure format$`,
        "u",
      ),
    );
  });
}

test("a git command that fails is an error, not an empty change list", () => {
  assert.throws(
    () => listChanges(repo.dir, "no-such-revision"),
    /git diff .*no-such-revision failed: /u,
  );
});

test("a base tree that git can't list is an error, not an empty file list", () => {
  const { dir } = initFixtureRepo({ "app.py": "VALUE = 1\n" });
  try {
    const snapshot = createRepoSnapshot(dir, "HEAD");
    fs.rmSync(path.join(dir, ".git"), { recursive: true });
    assert.throws(
      () => snapshot.listBaseTreeFiles(() => true),
      /git ls-tree .* failed: .*not a git repository/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool that could not finish fails the step in advisory mode and says how to fix it", () => {
  const { GITHUB_STEP_SUMMARY: _summary, ...stepEnv } = env;
  const outputFile = path.join(repo.dir, ".git", "step-output");
  const step = spawnSync(process.execPath, [RUN_SCRIPT], {
    cwd: repo.dir,
    encoding: "utf8",
    env: {
      ...stepEnv,
      GITHUB_OUTPUT: outputFile,
      ROOT_DIR: repo.dir,
      BASE_REF: "HEAD",
      STATIC_ANALYSIS_TOOL: "ruff",
      STATIC_ANALYSIS_MODE: "advisory",
    },
  });
  assert.equal(step.status, 1, step.stderr);
  assert.match(step.stderr, /\[error\] ruff: ruff exited 1 without parseable/u);
  assert.match(step.stderr, /ruff: Fix: correct the cause/u);
  assert.match(step.stderr, /ruff: Not a fix: /u);
  assert.match(fs.readFileSync(outputFile, "utf8"), /^ruff-outcome=not-judged$/mu);
});

function withFakeTool(tool, script, run) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-guard-one-"));
  try {
    writePinnedTool(bin, tool, `#!/usr/bin/env bash\n${script}\n`);
    return run({ ...env, PATH: `${bin}:${env.PATH}` });
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

for (const tool of ["ast-grep", "golangci", "osv-scanner"]) {
  test(`${tool} names the reason when it crashes without output`, () => {
    const crash = "echo 'RangeError: allocation failed' >&2; exit 1";
    withFakeTool(tool, crash, (toolEnv) =>
      assert.throws(
        () => checkWith(tool, toolEnv),
        /empty output instead of valid JSON: RangeError: allocation failed/u,
      ),
    );
  });
}
