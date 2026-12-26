import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { main, runPolicyLiterals } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

const VARS_REGISTRY = "components/configuration-switches/check-vars-registry.mjs";

function makeStandards(files) {
  const standards = makeTemporaryDirectory("policy-literals-std-");
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(standards, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return standards;
}

const reporting = (findings) =>
  `process.stdout.write(${JSON.stringify(JSON.stringify({ findings }))});\n`;

const UNREGISTERED_VAR = {
  file: ".github/workflows/ci.yml",
  line: 12,
  rule: "unregistered-var",
  message: "vars.UNKNOWN_FLAG is not declared in switches.json",
};

const runOn = (standardsRoot, mode) =>
  runPolicyLiterals({
    standardsRoot,
    targetRoot: makeTemporaryDirectory("policy-literals-repo-"),
    mode,
  });

test("the policy ratchets alone report model names and magic IDs", () => {
  const elsewhere = [
    "components/literal-ban-policy/check-literal-bans.mjs",
    "components/no-magic-ids/check-no-magic-ids.mjs",
  ];
  const { result } = runOn(
    makeStandards({
      "components/literal-ban-policy/model-version.json": "{}",
      ...Object.fromEntries(elsewhere.map((file) => [file, reporting([UNREGISTERED_VAR])])),
      [VARS_REGISTRY]: reporting([]),
    }),
    "enforcing",
  );
  assert.deepEqual(result, { check: "vars-registry", findings: [] });
});

test("a finding fails enforcing mode only", () => {
  const standards = makeStandards({ [VARS_REGISTRY]: reporting([UNREGISTERED_VAR]) });
  const advisory = runOn(standards, "advisory");
  assert.equal(advisory.ok, true);
  assert.deepEqual(advisory.result.findings, [UNREGISTERED_VAR]);
  assert.equal(runOn(standards, "enforcing").ok, false);
});

test("a checker that standards lacks is a problem, not a pass", () => {
  const { ok, result } = runOn(makeStandards({}), "enforcing");
  assert.equal(ok, false);
  assert.match(result.problem, /check-vars-registry\.mjs is missing .* Fix: .* Not a fix: /u);
});

test("advisory mode tolerates missing standards checkout while enforcing fails", () => {
  assert.equal(
    runPolicyLiterals({ standardsRoot: "", targetRoot: ".", mode: "advisory" }).ok,
    true,
  );
  assert.equal(
    runPolicyLiterals({ standardsRoot: "", targetRoot: ".", mode: "enforcing" }).ok,
    false,
  );
});

test("the step summary is headed by the check it reports", () => {
  const summary = path.join(makeTemporaryDirectory("policy-literals-summary-"), "summary.md");
  const exitCode = main({
    STANDARDS_ROOT: makeStandards({ [VARS_REGISTRY]: reporting([UNREGISTERED_VAR]) }),
    TARGET_ROOT: makeTemporaryDirectory("policy-literals-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(exitCode, 0);
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /^### Vars registry \(advisory\)\n.*unregistered-var: vars\.UNKNOWN_FLAG/su,
  );
});

test("allowed-case positive test: enforcing mode passes with zero findings for registered vars", () => {
  const standards = makeStandards({ [VARS_REGISTRY]: reporting([]) });
  const summary = path.join(makeTemporaryDirectory("policy-literals-ok-"), "summary.md");
  const exitCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: standards,
    TARGET_ROOT: makeTemporaryDirectory("policy-literals-clean-repo-"),
    GITHUB_STEP_SUMMARY: summary,
  });
  assert.equal(exitCode, 0);
  assert.match(
    fs.readFileSync(summary, "utf8"),
    /^### Vars registry \(enforcing\)\n```text\nvars-registry: passed\n```/su,
  );
});

test("enforcing mode blocks a planted unknown Actions variable", () => {
  const standards = makeStandards({
    [VARS_REGISTRY]: reporting([
      {
        file: ".github/workflows/ci.yml",
        line: 9,
        rule: "unregistered-var",
        message: "Unregistered Actions variable `vars.UNKNOWN_NAME`.",
      },
    ]),
  });
  const exitCode = main({
    MODE: "enforcing",
    STANDARDS_ROOT: standards,
    TARGET_ROOT: makeTemporaryDirectory("policy-literals-bad-repo-"),
  });
  assert.equal(exitCode, 1);
});

test("run-checks.yml and _run-checks-single.yml invoke Check vars registry in enforcing mode", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  for (const workflow of ["run-checks.yml", "_run-checks-single.yml"]) {
    const content = fs.readFileSync(path.join(repoRoot, ".github/workflows", workflow), "utf8");
    assert.match(
      content,
      /uses:\s*\$\/\.github\/actions\/check-policy-literals\r?\n\s+with:\r?\n\s+mode:\s*enforcing/u,
      `${workflow} must run check-policy-literals in enforcing mode`,
    );
  }
});
