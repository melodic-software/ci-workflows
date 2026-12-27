import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { main, runGlossaryPolicy } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

const CHECKER = "components/glossary-policy/check-glossaries.mjs";

function makeStandards(files) {
  const standards = makeTemporaryDirectory("glossary-policy-std-");
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(standards, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return standards;
}

const reporting = (findings, stats = { glossaryCount: 1, termCount: 2 }) =>
  `process.stdout.write(${JSON.stringify(JSON.stringify({ ok: findings.length === 0, stats, findings }))});\nprocess.exitCode = ${findings.length === 0 ? 0 : 1};\n`;

const FORMAT_FINDING = {
  file: "GLOSSARY.md",
  line: 7,
  rule: "emphasis-avoid-marker",
  message: 'Emphasized "Avoid:" marker is not allowed.',
  remediation: 'Replace the emphasized marker with plain "Avoid:" on its own line.',
};

const runOn = (standardsRoot, mode) =>
  runGlossaryPolicy({
    standardsRoot,
    targetRoot: makeTemporaryDirectory("glossary-policy-repo-"),
    mode,
  });

test("a finding fails enforcing mode only", () => {
  const standards = makeStandards({ [CHECKER]: reporting([FORMAT_FINDING]) });
  const advisory = runOn(standards, "advisory");
  assert.equal(advisory.ok, true);
  assert.deepEqual(advisory.result.findings, [FORMAT_FINDING]);
  assert.equal(runOn(standards, "enforcing").ok, false);
});

test("a missing glossary checker in standards fails closed in enforcing mode", () => {
  const { ok, result } = runOn(makeStandards({}), "enforcing");
  assert.equal(ok, false);
  assert.match(result.problem, /check-glossaries\.mjs is missing .* Fix: .* Not a fix: /u);
});

test("advisory mode tolerates missing standards checkout while enforcing fails", () => {
  assert.equal(
    runGlossaryPolicy({ standardsRoot: "", targetRoot: ".", mode: "advisory" }).ok,
    true,
  );
  assert.equal(
    runGlossaryPolicy({ standardsRoot: "", targetRoot: ".", mode: "enforcing" }).ok,
    false,
  );
});

test("step summary includes remediation advice for findings", () => {
  const summary = path.join(makeTemporaryDirectory("glossary-policy-summary-"), "summary.md");
  const exitCode = main({
    STANDARDS_ROOT: makeStandards({ [CHECKER]: reporting([FORMAT_FINDING]) }),
    TARGET_ROOT: makeTemporaryDirectory("glossary-policy-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(exitCode, 0);
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /^### Glossary policy \(advisory\)\n.*emphasis-avoid-marker:.*Fix: Replace the emphasized marker/su,
  );
});

test("enforcing mode passes with zero findings and reports stats", () => {
  const standards = makeStandards({
    [CHECKER]: reporting([], { glossaryCount: 0, termCount: 0 }),
  });
  const summary = path.join(makeTemporaryDirectory("glossary-policy-ok-"), "summary.md");
  const exitCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: standards,
    TARGET_ROOT: makeTemporaryDirectory("glossary-policy-clean-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(exitCode, 0);
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /^### Glossary policy \(enforcing\)\n```text\nglossary-policy: passed \(0 glossary file\(s\), 0 term\(s\)\)\n```/su,
  );
});

test("enforcing mode blocks a glossary policy violation", () => {
  const standards = makeStandards({ [CHECKER]: reporting([FORMAT_FINDING]) });
  const exitCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: standards,
    TARGET_ROOT: makeTemporaryDirectory("glossary-policy-bad-repo-"),
  });
  assert.equal(exitCode, 1);
});

test("run-checks.yml and _run-checks-single.yml invoke Check glossary policy in enforcing mode", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  for (const workflow of ["run-checks.yml", "_run-checks-single.yml"]) {
    const content = fs.readFileSync(path.join(repoRoot, ".github/workflows", workflow), "utf8");
    assert.match(
      content,
      /uses:\s*\$\/\.github\/actions\/check-glossary-policy\r?\n\s+with:\r?\n\s+mode:\s*enforcing/u,
      `${workflow} must run check-glossary-policy in enforcing mode`,
    );
  }
});
