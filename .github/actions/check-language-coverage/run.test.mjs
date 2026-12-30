import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { main, runLanguageCoverage } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

const CHECKER = "components/check-defaults/check-language-coverage.mjs";

function makeStandards(files) {
  const standards = makeTemporaryDirectory("language-coverage-std-");
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(standards, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return standards;
}

function makeGitRepo(files) {
  const repo = makeTemporaryDirectory("language-coverage-git-");
  execFileSync("git", ["-C", repo, "init", "-q"], { stdio: "pipe" });
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  execFileSync("git", ["-C", repo, "add", "-A"], { stdio: "pipe" });
  return repo;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function resolveRealStandardsRoot() {
  const fromEnv = String(process.env.REAL_STANDARDS_ROOT ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  const sibling = path.join(path.dirname(REPO_ROOT), "standards");
  return fs.existsSync(path.join(sibling, CHECKER)) ? sibling : "";
}

const reporting = (findings, stats) =>
  `process.stdout.write(${JSON.stringify(JSON.stringify({ ok: findings.length === 0, findings, stats }))});\nprocess.exitCode = ${findings.length === 0 ? 0 : 1};\n`;

const UNCOVERED_CPP = {
  file: "src/demo.cpp",
  extension: ".cpp",
  rule: "uncovered-language-extension",
  message:
    "Unmapped source extension '.cpp' in src/demo.cpp. Fix: register '.cpp' in components/check-defaults/language-coverage.json. Not a fix: ignoring or disabling the language-coverage check.",
};

const runOn = (standardsRoot, mode) =>
  runLanguageCoverage({
    standardsRoot,
    targetRoot: makeTemporaryDirectory("language-coverage-repo-"),
    mode,
  });

test("a finding fails enforcing mode only", () => {
  const standards = makeStandards({ [CHECKER]: reporting([UNCOVERED_CPP]) });
  const advisory = runOn(standards, "advisory");
  assert.equal(advisory.ok, true);
  assert.deepEqual(advisory.result.findings, [UNCOVERED_CPP]);
  assert.equal(runOn(standards, "enforcing").ok, false);
});

test("a missing language-coverage checker in standards fails closed in enforcing mode", () => {
  const { ok, result } = runOn(makeStandards({}), "enforcing");
  assert.equal(ok, false);
  assert.match(result.problem, /check-language-coverage\.mjs is missing .* Fix: .* Not a fix: /u);
});

test("advisory mode tolerates missing standards checkout while enforcing fails", () => {
  assert.equal(
    runLanguageCoverage({ standardsRoot: "", targetRoot: ".", mode: "advisory" }).ok,
    true,
  );
  assert.equal(
    runLanguageCoverage({ standardsRoot: "", targetRoot: ".", mode: "enforcing" }).ok,
    false,
  );
});

test("step summary includes A2 remediation advice for uncovered extensions", () => {
  const summary = path.join(makeTemporaryDirectory("language-coverage-summary-"), "summary.md");
  const exitCode = main({
    STANDARDS_ROOT: makeStandards({ [CHECKER]: reporting([UNCOVERED_CPP]) }),
    TARGET_ROOT: makeTemporaryDirectory("language-coverage-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(exitCode, 0);
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /^### Language coverage \(advisory\)\n.*uncovered-language-extension:.*Fix: .*Not a fix: /su,
  );
});

test("enforcing mode passes with zero findings and blocks uncovered extensions", () => {
  const cleanSummary = path.join(makeTemporaryDirectory("language-coverage-ok-"), "summary.md");
  const cleanCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: makeStandards({ [CHECKER]: reporting([]) }),
    TARGET_ROOT: makeTemporaryDirectory("language-coverage-clean-repo-"),
    GITHUB_STEP_SUMMARY: cleanSummary,
  });
  assert.equal(cleanCode, 0);
  assert.match(
    fs.readFileSync(cleanSummary, "utf8"),
    /^### Language coverage \(enforcing\)\n```text\nlanguage-coverage: passed\n```/su,
  );

  const badCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: makeStandards({ [CHECKER]: reporting([UNCOVERED_CPP]) }),
    TARGET_ROOT: makeTemporaryDirectory("language-coverage-bad-repo-"),
  });
  assert.equal(badCode, 1);
});

test("the step summary counts the checked files, and the excluded ones for each reason", () => {
  const summary = path.join(makeTemporaryDirectory("language-coverage-stats-"), "summary.md");
  const stats = { checked: 7, excluded: { "A drawing.": 2, "Test data.": 30 } };
  main({
    MODE: "enforcing",
    STANDARDS_ROOT: makeStandards({ [CHECKER]: reporting([], stats) }),
    TARGET_ROOT: makeTemporaryDirectory("language-coverage-stats-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /passed \(7 file\(s\) checked, 32 excluded\)\n {2}30: Test data\.\n {2}2: A drawing\.\n/u,
  );
});

const REAL_STANDARDS = resolveRealStandardsRoot();

test("real standards engine blocks uncovered .cpp and passes covered files and fixtures", {
  skip: REAL_STANDARDS === "" ? "REAL_STANDARDS_ROOT is not set" : false,
}, () => {
  const cleanRepo = makeGitRepo({
    "src/app.ts": "export const ok = true;\n",
    "README.md": "# Demo\n",
    "scripts/run.sh": "#!/usr/bin/env bash\necho ok\n",
    "fixtures/demo.cpp": "int main() { return 0; }\n",
  });
  const cleanResult = runLanguageCoverage({
    standardsRoot: REAL_STANDARDS,
    targetRoot: cleanRepo,
    mode: "enforcing",
  });
  assert.equal(cleanResult.ok, true);
  assert.deepEqual(cleanResult.result.findings, []);

  const badRepo = makeGitRepo({
    "src/app.ts": "export const ok = true;\n",
    "src/demo.cpp": "int main() { return 0; }\n",
  });
  const badResult = runLanguageCoverage({
    standardsRoot: REAL_STANDARDS,
    targetRoot: badRepo,
    mode: "enforcing",
  });
  assert.equal(badResult.ok, false);
  assert.equal(badResult.result.findings.length, 1);
  assert.equal(badResult.result.findings[0]?.file, "src/demo.cpp");
  assert.match(badResult.result.findings[0]?.message ?? "", /Fix: .*Not a fix: /u);
});

test("run-checks.yml and _run-checks-single.yml invoke Check language coverage in enforcing mode", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  for (const workflow of ["run-checks.yml", "_run-checks-single.yml"]) {
    const content = fs.readFileSync(path.join(repoRoot, ".github/workflows", workflow), "utf8");
    assert.match(
      content,
      /uses:\s*\$\/\.github\/actions\/check-language-coverage\r?\n\s+with:\r?\n\s+mode:\s*enforcing/u,
      `${workflow} must run check-language-coverage in enforcing mode`,
    );
  }
});
