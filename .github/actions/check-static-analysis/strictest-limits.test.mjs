import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const RUN_PATH = path.join(import.meta.dirname, "run.mjs");
const RATCHETS = ".github/static-analysis-ratchets.json";
const ONE_FINDING_PER_FILE = `#!/usr/bin/env bash
while [[ "$1" != -- ]]; do shift; done
shift
for target in "$@"; do
  [[ "$target" == *.yml ]] && echo "$target:1:1: [error] syntax error (syntax)"
done
exit 1
`;

const ratchets = (tools) => JSON.stringify({ tools });
const AUTOMATION = "automation.json";
const automation = (mode) =>
  JSON.stringify({
    checks: { staticAnalysis: { tools: { yamllint: { mode } } } },
  });

function repoWithOneOldFinding(t, baseRatchets, baseFiles = {}) {
  const { dir, gitEnv } = initFixtureRepo({
    "old.yml": "a: 1\n",
    ...baseFiles,
    ...(baseRatchets === undefined ? {} : { [RATCHETS]: baseRatchets }),
  });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ratchet-bin-"));
  writePinnedTool(bin, "yamllint", ONE_FINDING_PER_FILE);
  writeFiles(bin, { ".yamllint.yaml": "" });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const env = {
    ...gitEnv,
    PATH: `${bin}:${gitEnv.PATH ?? ""}`,
    STANDARDS_DIR: bin,
  };
  const check = (baseRef = "main", options = {}) =>
    runStaticAnalysisCheck({
      tool: "yamllint",
      rootDir: dir,
      baseRef,
      standardsDir: bin,
      env,
      ...options,
    });
  const git = (...args) => execFileSync("git", args, { cwd: dir, env });
  const commit = (files) => {
    writeFiles(dir, files);
    git("add", "-A");
    git("commit", "-q", "-m", "change");
  };
  const stepLog = (options = {}) => {
    const { GITHUB_OUTPUT: _output, GITHUB_STEP_SUMMARY: _summary, ...stepEnv } = env;
    return spawnSync(process.execPath, [RUN_PATH, "--tool=yamllint"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...stepEnv, ROOT_DIR: dir, BASE_REF: "main", ...options },
    });
  };
  return { dir, check, commit, git, stepLog };
}

test("a change that raises or drops a ceiling is judged by the base branch's ceiling", (t) => {
  const { dir, check } = repoWithOneOldFinding(t, ratchets({ yamllint: { maxFindings: 0 } }));
  for (const [label, change] of [
    [
      "raised",
      () =>
        writeFiles(dir, {
          [RATCHETS]: ratchets({ yamllint: { maxFindings: 5 } }),
        }),
    ],
    ["entry removed", () => writeFiles(dir, { [RATCHETS]: ratchets({ knip: {} }) })],
    ["file removed", () => fs.rmSync(path.join(dir, RATCHETS))],
  ]) {
    change();
    for (const baseRef of ["main", "refs/heads/main"]) {
      const result = check(baseRef);
      assert.equal(result.ok, false, label);
      assert.match(result.report.summary, /\(ceiling 0\)/u, label);
    }
  }
  assert.equal(check("").ok, true, "without a base branch the file rules");
});

test("a change that lowers a ceiling, or adds one the base branch lacks, is judged by its own", (t) => {
  for (const baseRatchets of [
    ratchets({ yamllint: { maxFindings: 5 } }),
    ratchets({ knip: { maxFindings: 5 } }),
    undefined,
  ]) {
    const { dir, check } = repoWithOneOldFinding(t, baseRatchets);
    assert.equal(check().ok, true);
    writeFiles(dir, { [RATCHETS]: ratchets({ yamllint: { maxFindings: 0 } }) });
    assert.equal(check().ok, false);
  }
});

test("the stricter mode of the base branch and the change wins", (t) => {
  for (const [base, head, expected] of [
    ["enforcing", "advisory", "enforcing"],
    ["advisory", "enforcing", "enforcing"],
    ["auto", "advisory", "auto"],
  ]) {
    const { dir, check } = repoWithOneOldFinding(t, undefined, {
      [AUTOMATION]: automation(base),
    });
    writeFiles(dir, { [AUTOMATION]: automation(head) });
    assert.equal(check().mode, expected);
  }
});

test("a mode in the ratchet file fails, and moving it to automation.json clears the check", (t) => {
  const { dir, stepLog } = repoWithOneOldFinding(t, ratchets({ yamllint: { maxFindings: 1 } }));
  writeFiles(dir, { [RATCHETS]: ratchets({ yamllint: { maxFindings: 1, mode: "auto" } }) });
  const failed = stepLog();
  assert.equal(failed.status, 1);
  assert.match(
    failed.stderr,
    /static-analysis-ratchets\.json: "mode" is not read here, and it is set for yamllint\..*Fix: delete "mode" here\..*tools\.<tool>\.mode in automation\.json/u,
  );
  assert.match(failed.stderr, /Not a fix: /u);
  writeFiles(dir, {
    [RATCHETS]: ratchets({ yamllint: { maxFindings: 1 } }),
    [AUTOMATION]: automation("auto"),
  });
  assert.equal(stepLog().status, 0);
});

for (const [form, command] of [
  ["::", "\n::set-output name=yamllint-outcome::success"],
  ["##[", " ##[set-output name=yamllint-outcome;]success"],
]) {
  test(`text of the ratchet file cannot start a ${form} workflow command`, (t) => {
    const { dir, stepLog } = repoWithOneOldFinding(t);
    for (const text of [
      ratchets({ yamllint: { mode: "auto" }, [`x${command}`]: { mode: "auto" } }),
      `${command.trim()}\n`,
    ]) {
      writeFiles(dir, { [RATCHETS]: text });
      const { status, stderr } = stepLog();
      assert.equal(status, 1);
      assert.doesNotMatch(stderr, /^\s*::set-output|##\[/mu);
    }
  });
}

for (const file of [RATCHETS, AUTOMATION]) {
  test(`an error about ${file} names the file and does not quote it`, (t) => {
    const { dir, stepLog } = repoWithOneOldFinding(t);
    writeFiles(dir, { [file]: "x\n::error::y" });
    const { status, stderr } = stepLog();
    assert.equal(status, 1);
    assert.match(
      stderr,
      /\[error\] .*\.json: Expected valid JSON, found .* line 1 column 1\. Fix: .*\n.*Blocked: /u,
    );
    assert.doesNotMatch(stderr, /::error::y/u);
    assert.doesNotMatch(stderr, /^\s*::/mu);
  });
}

test("a file name cannot start a workflow command", (t) => {
  const { dir, git, stepLog } = repoWithOneOldFinding(t);
  writeFiles(dir, {
    "a\n::error::x.yml": "a: 1\n",
    "b ##[error]x.yml": "a: 1\n",
    [AUTOMATION]: automation("enforcing"),
  });
  git("add", "-A");
  const { status, stderr } = stepLog();
  assert.equal(status, 1);
  assert.match(stderr, /b ## \[error\]x\.yml/u);
  assert.doesNotMatch(stderr, /^\s*::error|##\[/mu);
});

test("a change can delete a mode that the ratchet file has on the base branch, and the ceiling there still applies", (t) => {
  const { dir, check } = repoWithOneOldFinding(
    t,
    ratchets({ yamllint: { maxFindings: 0, mode: "advisory" } }),
  );
  writeFiles(dir, { [RATCHETS]: ratchets({ yamllint: { maxFindings: 5 } }) });
  const result = check();
  assert.equal(result.mode, "auto");
  assert.match(result.report.summary, /\(ceiling 0\)/u);
});

test("a mode that only the change sets can't loosen the caller's mode", (t) => {
  for (const [file, content] of [
    [AUTOMATION, automation("advisory")],
    [".github/automation.json", automation("advisory")],
  ]) {
    const { dir, check, commit } = repoWithOneOldFinding(t);
    writeFiles(dir, { [file]: content });
    const result = check("main", { mode: "enforcing" });
    assert.equal(result.mode, "enforcing", file);
    assert.equal(result.ok, false, file);
    commit({});
    assert.equal(
      check("main", { mode: "enforcing" }).mode,
      "advisory",
      `${file} counts once it is on the base branch`,
    );
  }
});

test("a change that removes a looser mode is judged by the caller's mode at once", (t) => {
  const { dir, check } = repoWithOneOldFinding(t, undefined, {
    [AUTOMATION]: automation("advisory"),
  });
  fs.rmSync(path.join(dir, AUTOMATION));
  const result = check("main", { mode: "enforcing" });
  assert.equal(result.mode, "enforcing");
  assert.deepEqual(result.keptFromBase, []);
});

test("a ceiling that the base branch lowered later binds only a change to the limits", (t) => {
  const { check, commit, git, stepLog } = repoWithOneOldFinding(
    t,
    ratchets({ yamllint: { maxFindings: 1 } }),
  );
  git("switch", "-q", "-c", "topic");
  commit({ "README.md": "docs\n" });
  git("switch", "-q", "main");
  git("rm", "-q", "old.yml");
  commit({ [RATCHETS]: ratchets({ yamllint: { maxFindings: 0 } }) });
  git("switch", "-q", "topic");
  assert.equal(check().ok, true);

  commit({ [RATCHETS]: ratchets({ yamllint: { maxFindings: 1 }, knip: {} }) });
  assert.equal(check().ok, false);
  assert.match(
    stepLog().stderr,
    /If this change does not loosen it, main was tightened later: update this branch from main\./u,
  );
  git("merge", "-q", "-X", "theirs", "-m", "update", "main");
  assert.equal(check().ok, true, "updating the branch clears it");
});

test("a base branch that can't be read stops the run and names the cause", (t) => {
  const { dir, check, commit } = repoWithOneOldFinding(t);
  assert.throws(
    () => check("no-such-branch"),
    /the base branch no-such-branch is not in this clone.* Fetch that branch/u,
  );
  fs.mkdirSync(path.join(dir, ".github"));
  fs.symlinkSync("elsewhere.json", path.join(dir, RATCHETS));
  commit({});
  assert.throws(
    () => check(),
    /cannot read .*static-analysis-ratchets\.json on main as a regular file/u,
  );
});

test("an empty settings file gets the smallest content that clears the error", (t) => {
  const { check, commit } = repoWithOneOldFinding(t, ratchets({}), { [AUTOMATION]: "{}" });
  for (const [file, content] of [
    [RATCHETS, '{"tools": {}}'],
    [AUTOMATION, '{"schemaVersion": 1}'],
  ]) {
    commit({ [file]: "" });
    const fix = `found an empty file. Fix: write ${content} and `;
    assert.throws(
      () => check(),
      ({ message }) => message.includes(fix),
    );
    commit({ [file]: content });
    assert.equal(check().ok, true);
  }
});

test("a change can repair a base branch file that is not valid JSON", (t) => {
  const { dir, check } = repoWithOneOldFinding(t, "{");
  assert.throws(() => check(), /static-analysis-ratchets\.json: Expected valid JSON, found /u);
  writeFiles(dir, { [RATCHETS]: ratchets({ yamllint: { maxFindings: 1 } }) });
  assert.equal(check().ok, true);
});

test("the log names a kept limit only when that limit decides the result", (t) => {
  const { dir, stepLog } = repoWithOneOldFinding(
    t,
    ratchets({ yamllint: { maxFindings: 1 }, biome: { maxFindings: 0 } }),
    { [AUTOMATION]: automation("enforcing") },
  );
  writeFiles(dir, {
    [AUTOMATION]: "{}",
    [RATCHETS]: ratchets({ yamllint: { maxFindings: 5 } }),
  });
  const notices = (options) =>
    stepLog(options)
      .stderr.split("\n")
      .filter((line) => line.startsWith("[notice]"));
  const kept = (limit, advice = "") =>
    `[notice] yamllint: ${limit}. A change is held to the stricter limit of its base branch, main.${advice}`;

  assert.deepEqual(notices({ STATIC_ANALYSIS_MODE_YAMLLINT: "enforcing" }), []);
  assert.deepEqual(notices(), [
    kept(
      "mode is enforcing, not auto",
      " If this change does not loosen it, main was tightened later: update this branch from main.",
    ),
  ]);
  assert.deepEqual(
    notices({
      STATIC_ANALYSIS_MODE_YAMLLINT: "auto",
      OPTIONS_JSON: '{"yamllint-mode": "auto"}',
    }),
    [kept("maxFindings is 1, not 5")],
  );
  fs.rmSync(path.join(dir, "old.yml"));
  assert.deepEqual(notices(), [], "a skipped tool has no limit to report");
});
