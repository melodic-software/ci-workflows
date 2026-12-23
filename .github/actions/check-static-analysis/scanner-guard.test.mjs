import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/checks";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { createRepoSnapshot, listChanges } from "./tools/git-snapshots.mjs";

const RUN_SCRIPT = path.join(import.meta.dirname, "run.mjs");

const FAILING_RUNS = {
  "osv-scanner": { stdout: '{"results":[]}', status: 1 },
  biome: { stdout: '{"diagnostics":[]}', status: 1 },
  ruff: { stdout: "[]", status: 1 },
  knip: { stdout: '{"issues":[]}', status: 1 },
  vulture: { stdout: "", status: 3 },
  "ast-grep": { stdout: "[]", status: 1 },
  golangci: { binary: "golangci-lint", stdout: '{"Issues":[]}', status: 1 },
  ty: { stdout: "", status: 1 },
  hadolint: { stdout: "[]", status: 1 },
  yamllint: { stdout: "", status: 1 },
  tombi: { stdout: "", status: 1 },
};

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
    "settings.toml": "value = 1\n",
  });
  writeFiles(repo.dir, { "app.py": "VALUE = 2\n" });
  standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-guard-std-"));
  writeFiles(standardsDir, {
    ".hadolint.yaml": "",
    ".yamllint.yaml": "",
    "components/ast-grep/sgconfig.yaml": "",
  });
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-guard-bin-"));
  for (const [tool, run] of Object.entries(FAILING_RUNS)) {
    fs.writeFileSync(
      path.join(fakeBin, run.binary ?? tool),
      `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in --output-file=*) printf '%s' '${run.stdout}' >"\${arg#--output-file=}" ;; esac
done
printf '%s' '${run.stdout}'
echo 'new failure format' >&2
exit ${String(run.status)}
`,
      { mode: 0o755 },
    );
  }
  env = { ...repo.gitEnv, PATH: `${fakeBin}:${repo.gitEnv.PATH || ""}` };
});

after(() => {
  fs.rmSync(repo.dir, { recursive: true, force: true });
  fs.rmSync(standardsDir, { recursive: true, force: true });
  fs.rmSync(fakeBin, { recursive: true, force: true });
});

for (const tool of STATIC_ANALYSIS_TOOLS) {
  test(`${tool} fails when it exits non-zero and reports nothing readable`, () => {
    const { status } = FAILING_RUNS[tool];
    assert.throws(
      () =>
        runStaticAnalysisCheck({
          tool,
          rootDir: repo.dir,
          mode: "enforcing",
          standardsDir,
          env,
        }),
      new RegExp(
        `^Error: ${tool} exited ${String(status)} without parseable findings: new failure format$`,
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
  const {
    GITHUB_OUTPUT: _output,
    GITHUB_STEP_SUMMARY: _summary,
    ...stepEnv
  } = env;
  const step = spawnSync(process.execPath, [RUN_SCRIPT], {
    cwd: repo.dir,
    encoding: "utf8",
    env: {
      ...stepEnv,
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
});

function withFakeTool(name, script, run) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-guard-one-"));
  try {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${script}\n`, {
      mode: 0o755,
    });
    return run({ ...env, PATH: `${bin}:${env.PATH}` });
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

const checkWith = (tool, toolEnv) =>
  runStaticAnalysisCheck({
    tool,
    rootDir: repo.dir,
    mode: "enforcing",
    standardsDir,
    env: toolEnv,
  });

for (const tool of ["knip", "ast-grep", "golangci", "osv-scanner"]) {
  test(`${tool} names the reason when it crashes without output`, () => {
    const crash = "echo 'RangeError: allocation failed' >&2; exit 1";
    withFakeTool(FAILING_RUNS[tool].binary ?? tool, crash, (toolEnv) =>
      assert.throws(
        () => checkWith(tool, toolEnv),
        /empty output instead of valid JSON: RangeError: allocation failed/u,
      ),
    );
  });
}

test("knip runs without the parser mode that needs more memory than a small runner has", () => {
  const script =
    'if [[ "$KNIP_DISABLE_RAW_TRANSFER" != 1 ]]; then exit 2; fi; echo \'{"issues":[]}\'';
  withFakeTool("knip", script, (toolEnv) =>
    assert.equal(checkWith("knip", toolEnv).blockingFindings.length, 0),
  );
});
