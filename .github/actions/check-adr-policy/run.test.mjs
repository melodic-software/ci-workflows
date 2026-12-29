import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { main, runAdrPolicy } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

const CHECKER = "components/adr-policy/check-adrs.mjs";

function makeStandards(files) {
  const standards = makeTemporaryDirectory("adr-policy-std-");
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(standards, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return standards;
}

const reporting = (
  findings,
  stats = { adrCount: 1, findingCount: findings.length },
  notes = [],
) => {
  const hasError = findings.some((f) => f.severity === "error");
  const payload = JSON.stringify({ ok: !hasError, stats, findings, notes });
  const code = hasError ? 1 : 0;
  return `process.stdout.write(${JSON.stringify(payload)});\nprocess.exitCode = ${code};\n`;
};

const ERROR_FINDING = {
  file: "docs/adr/0001-use-queues.md",
  line: 3,
  severity: "error",
  rule: "forbidden-metadata",
  message: 'The "Status:" metadata field is forbidden.',
  remediation: "Fix: Remove the metadata line; live ADRs are active by presence.",
};

const WARNING_FINDING = {
  file: "docs/adr/0001-use-queues.md",
  line: 1,
  severity: "warning",
  rule: "soft-word-limit",
  message: "The record has 260 words, exceeding the 220-word target.",
  remediation:
    "Fix: Shorten the record to 220 words or fewer by linking to implementation details.",
};

const runOn = (standardsRoot, mode) =>
  runAdrPolicy({
    standardsRoot,
    targetRoot: makeTemporaryDirectory("adr-policy-repo-"),
    mode,
  });

test("an error finding fails enforcing mode only", () => {
  const standards = makeStandards({ [CHECKER]: reporting([ERROR_FINDING]) });
  const advisory = runOn(standards, "advisory");
  assert.equal(advisory.ok, true);
  assert.deepEqual(advisory.result.findings, [ERROR_FINDING]);
  assert.equal(runOn(standards, "enforcing").ok, false);
});

test("warning-only findings pass enforcing mode and emit warning annotations", () => {
  const standards = makeStandards({
    [CHECKER]: reporting([WARNING_FINDING], { adrCount: 1, findingCount: 1 }, [
      "Skipped retired ADR numbers because the checkout is shallow.",
    ]),
  });
  const summary = path.join(makeTemporaryDirectory("adr-policy-warn-"), "summary.md");
  const chunks = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let exitCode = -1;
  try {
    exitCode = main({
      MODE: "enforcing",
      STANDARDS_ROOT: standards,
      TARGET_ROOT: makeTemporaryDirectory("adr-policy-warn-repo-"),
      GITHUB_STEP_SUMMARY: summary,
    });
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(exitCode, 0);
  const stdout = chunks.join("");
  assert.match(
    stdout,
    /^::notice title=adr-policy::Skipped retired ADR numbers because the checkout is shallow\.$/mu,
  );
  assert.match(
    stdout,
    /^::warning file=docs\/adr\/0001-use-queues\.md,line=1,title=adr-policy soft-word-limit::/mu,
  );
  assert.doesNotMatch(stdout, /^::error/mu);
  assert.doesNotMatch(stdout, /Fix: Fix:/u);
  const summaryText = fs.readFileSync(summary, "utf8");
  assert.match(summaryText, /^### ADR policy \(enforcing\)\n```text\nadr-policy: 1 finding\(s\)/su);
  assert.match(summaryText, /adr-policy: Skipped retired ADR numbers/u);
});

test("a missing ADR checker in standards fails closed in enforcing mode", () => {
  const { ok, result } = runOn(makeStandards({}), "enforcing");
  assert.equal(ok, false);
  assert.match(result.problem, /check-adrs\.mjs is missing .* Fix: .* Not a fix: /u);
});

test("advisory mode tolerates missing standards checkout while enforcing fails", () => {
  assert.equal(runAdrPolicy({ standardsRoot: "", targetRoot: ".", mode: "advisory" }).ok, true);
  assert.equal(runAdrPolicy({ standardsRoot: "", targetRoot: ".", mode: "enforcing" }).ok, false);
});

test("enforcing mode passes with zero findings and reports ADR count", () => {
  const standards = makeStandards({
    [CHECKER]: reporting([], { adrCount: 0, findingCount: 0 }),
  });
  const summary = path.join(makeTemporaryDirectory("adr-policy-ok-"), "summary.md");
  const exitCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: standards,
    TARGET_ROOT: makeTemporaryDirectory("adr-policy-clean-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(exitCode, 0);
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /^### ADR policy \(enforcing\)\n```text\nadr-policy: passed \(0 ADR file\(s\)\)\n```/su,
  );
});

test("checker exiting non-zero with only warnings fails closed and preserves warnings and notes", () => {
  const payload = JSON.stringify({
    ok: false,
    stats: { adrCount: 1, findingCount: 1 },
    findings: [WARNING_FINDING],
    notes: ["Skipped retired ADR numbers because the checkout is shallow."],
  });
  const failingWarnings = [
    `process.stdout.write(${JSON.stringify(payload)});`,
    'process.stderr.write("internal crash");',
    "process.exitCode = 1;",
  ].join("\n");
  const standards = makeStandards({ [CHECKER]: failingWarnings });
  const summary = path.join(makeTemporaryDirectory("adr-policy-fail-warn-"), "summary.md");
  const chunks = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let exitCode = -1;
  try {
    exitCode = main({
      MODE: "enforcing",
      STANDARDS_ROOT: standards,
      TARGET_ROOT: makeTemporaryDirectory("adr-policy-fail-warn-repo-"),
      GITHUB_STEP_SUMMARY: summary,
    });
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(exitCode, 1);
  const stdout = chunks.join("");
  assert.match(stdout, /^::error title=adr-policy::.*exited 1.*internal crash/mu);
  assert.match(stdout, /^::notice title=adr-policy::Skipped retired ADR numbers/mu);
  assert.match(
    stdout,
    /^::warning file=docs\/adr\/0001-use-queues\.md,line=1,title=adr-policy soft-word-limit::/mu,
  );
  const summaryText = fs.readFileSync(summary, "utf8");
  assert.match(summaryText, /exited 1.*internal crash/u);
  assert.match(summaryText, /Skipped retired ADR numbers/u);
  assert.match(summaryText, /soft-word-limit/u);
});

test("enforcing mode blocks an ADR policy error", () => {
  const standards = makeStandards({ [CHECKER]: reporting([ERROR_FINDING]) });
  const exitCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: standards,
    TARGET_ROOT: makeTemporaryDirectory("adr-policy-bad-repo-"),
  });
  assert.equal(exitCode, 1);
});

test("run-checks.yml and _run-checks-single.yml invoke Check ADR policy in enforcing mode", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  for (const workflow of ["run-checks.yml", "_run-checks-single.yml"]) {
    const content = fs.readFileSync(path.join(repoRoot, ".github/workflows", workflow), "utf8");
    assert.match(
      content,
      /uses:\s*\$\/\.github\/actions\/check-adr-policy\r?\n\s+with:\r?\n\s+mode:\s*enforcing/u,
      `${workflow} must run check-adr-policy in enforcing mode`,
    );
    assert.match(
      content,
      /name:\s*Deepen history for ADR policy[\s\S]*?uses:\s*\$\/\.github\/actions\/download-full-history/u,
      `${workflow} must deepen history for ADR policy`,
    );
  }
});
