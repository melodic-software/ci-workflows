import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import {
  DEFAULT_PARALLEL_CHECK_IDS,
  evaluateChecksOutcome,
  evaluateStaticAnalysisRatchet,
  parseAstGrepJsonFindings,
  parseGolangciJsonFindings,
  parseHadolintJsonFindings,
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "./index.ts";
import policy from "./standards/components/policy-ratchets/policy.json" with {
  type: "json",
};

test("static-analysis parsers handle ast-grep and golangci and checks-summary covers run-checks tools", () => {
  const astFindings = parseAstGrepJsonFindings(
    JSON.stringify([
      {
        file: "./src/x.ts",
        ruleId: "no-boolean-literal-equality-ts",
        message: "Avoid comparing booleans",
        range: { start: { line: 6, column: 6 } },
      },
    ]),
  );
  assert.equal(astFindings.length, 1);
  assert.equal(astFindings[0]?.line, 7);
  assert.equal(astFindings[0]?.tool, "ast-grep");

  const goFindings = parseGolangciJsonFindings(
    JSON.stringify({
      Issues: [
        {
          FromLinter: "gocyclo",
          Text: "cyclomatic complexity 17 is high",
          Pos: { Filename: "pkg/a.go", Line: 42 },
        },
      ],
    }),
  );
  assert.equal(goFindings.length, 1);
  assert.equal(goFindings[0]?.tool, "golangci");
  assert.equal(goFindings[0]?.line, 42);

  const ratchet = evaluateStaticAnalysisRatchet({
    tool: "golangci",
    findings: goFindings,
    baseFindings: [],
    changedFiles: ["pkg/a.go"],
    mode: "auto",
  });
  assert.equal(ratchet.ok, false);
  assert.equal(ratchet.blockingFindings.length, 1);

  assert.ok(DEFAULT_PARALLEL_CHECK_IDS.includes("policy-ratchets"));
  assert.ok(DEFAULT_PARALLEL_CHECK_IDS.includes("ast-grep"));
  assert.ok(DEFAULT_PARALLEL_CHECK_IDS.includes("golangci"));
  const summary = evaluateChecksOutcome({
    outcomes: {
      "policy-ratchets": "success",
      "ast-grep": "failure",
      golangci: "skipped",
    },
  });
  assert.equal(summary.outcome, "failure");
  assert.deepEqual(summary.failedChecks, ["ast-grep"]);
  assert.match(
    summary.failureMessage,
    /^Failed: ast-grep\. Open the step .* fix the lines .* Not a fix: /u,
  );
  assert.equal(
    evaluateChecksOutcome({ outcomes: { "ast-grep": "success" } })
      .failureMessage,
    "",
  );
});

test("static-analysis parsers handle ty, hadolint, yamllint, and tombi outputs", () => {
  const tyFindings = parseTyConciseFindings(
    "/repo/src/app.py:12:5: error[invalid-return-type] expected str, found int\nFound 1 diagnostic\n",
    "/repo",
  );
  assert.equal(tyFindings.length, 1);
  assert.deepEqual(tyFindings[0], {
    tool: "ty",
    file: "src/app.py",
    line: 12,
    code: "invalid-return-type",
    message: "expected str, found int",
  });

  const hadolintFindings = parseHadolintJsonFindings(
    JSON.stringify([
      {
        file: "/repo/Dockerfile",
        line: 4,
        code: "DL3006",
        message: "Always tag the version of an image explicitly",
      },
    ]),
    "/repo",
  );
  assert.equal(hadolintFindings.length, 1);
  assert.deepEqual(hadolintFindings[0], {
    tool: "hadolint",
    file: "Dockerfile",
    line: 4,
    code: "DL3006",
    message: "Always tag the version of an image explicitly",
  });

  const yamlFindings = parseYamllintParsableFindings(
    '/repo/.github/config.yaml:8:1: [error] duplication of key "a" (key-duplicates)\n',
    "/repo",
  );
  assert.equal(yamlFindings.length, 1);
  assert.deepEqual(yamlFindings[0], {
    tool: "yamllint",
    file: ".github/config.yaml",
    line: 8,
    code: "key-duplicates",
    message: 'duplication of key "a"',
  });

  const tombiFindings = parseTombiGithubFindings(
    "::error file=/repo/pyproject.toml,line=3,endLine=3,title=tombi (syntax/expected-bracket-end)::/repo/pyproject.toml:3:5: expected ']'\n",
    "/repo",
  );
  assert.equal(tombiFindings.length, 1);
  assert.deepEqual(tombiFindings[0], {
    tool: "tombi",
    file: "pyproject.toml",
    line: 3,
    code: "syntax/expected-bracket-end",
    message: "/repo/pyproject.toml:3:5: expected ']'",
  });
});

test("the shipped ratchet defaults are the synced policy.json", () => {
  const {
    $schema: _schema,
    schemaVersion: _schemaVersion,
    mode: _mode,
    ...ratchets
  } = policy;
  assert.deepEqual(DEFAULT_AUTOMATION_CONFIG.checks.ratchets, ratchets);
});
