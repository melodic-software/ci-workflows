import assert from "node:assert/strict";
import test from "node:test";

import { isSecuritySensitiveChange, reducePrPipelineVerdicts, scoreMergeRisk } from "./index.ts";
import { SECURITY_PATH_PATTERN } from "./merge-risk.ts";
import { HEAD_SHA } from "./pull-request-review.fixture.ts";

test("SECURITY_PATH_PATTERN preserves path matching without polynomial backtracking", () => {
  const cases: readonly [string, boolean][] = [
    [".github/workflows/x.yml", true],
    ["a/.github/workflows/x", true],
    ["x.github/workflows/y", false],
    ["pkg/.github/workflows", false],
    ["src/auth/x.ts", true],
    ["TOKEN.md", true],
    ["security.ts", true],
    ["sub/rbac/policy.json", true],
    ["oauth-client.ts", true],
    ["secrets/key.pem", true],
    ["sandbox/run.sh", true],
    ["permissions.ts", true],
    ["trust-gate.ts", true],
    ["zizmor.yml", true],
    ["gitleaks.toml", true],
    ["docs/readme.md", false],
    ["src/list.ts", false],
    ["infra/runner.tf", false],
  ];
  const fileChange = (filename: string) => ({
    filename,
    additions: 1,
    deletions: 0,
    changes: 1,
  });
  for (const [filePath, expected] of cases) {
    assert.equal(SECURITY_PATH_PATTERN.test(filePath), expected, filePath);
    const assessment = scoreMergeRisk({ files: [fileChange(filePath)] });
    assert.equal(
      assessment.signals.some((signal) => signal.id === "security-path"),
      expected,
      `scoreMergeRisk ${filePath}`,
    );
    assert.equal(
      isSecuritySensitiveChange({
        files: [{ filename: filePath }],
        filesTruncated: false,
      }),
      expected,
      `isSecuritySensitiveChange ${filePath}`,
    );
  }

  const siblingCases: readonly [string, readonly string[]][] = [
    ["infra/billing/plan.ts", ["billing"]],
    ["src/QUOTA.json", ["billing"]],
    ["infra/runner.tf", ["billing"]],
    ["migrations/001.ts", ["migration"]],
    ["db/migration/init.ts", ["migration"]],
    ["xmigrations/001.ts", []],
    ["db/init.sql", ["migration"]],
    ["db/init.sql.txt", []],
    ["src/schema-v2.ts", ["migration"]],
    ["scripts/backfill.py", ["migration"]],
    ["src/mutex.go", ["concurrency"]],
    ["pkg/lockfile.ts", ["concurrency"]],
    ["docs/readme.md", []],
  ];
  for (const [filePath, expectedSignals] of siblingCases) {
    const assessment = scoreMergeRisk({ files: [fileChange(filePath)] });
    assert.deepEqual(
      assessment.signals.map((signal) => signal.id),
      expectedSignals,
      `scoreMergeRisk signals for ${filePath}`,
    );
  }

  const pathological = `/${"/a".repeat(50_000)}`;
  const startedAt = performance.now();
  assert.equal(SECURITY_PATH_PATTERN.test(pathological), false);
  assert.equal(
    isSecuritySensitiveChange({
      files: [{ filename: pathological }],
      filesTruncated: false,
    }),
    false,
  );
  assert.deepEqual(scoreMergeRisk({ files: [fileChange(pathological)] }).signals, []);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 200, `expected linear match under 200ms, got ${elapsedMs.toFixed(1)}ms`);
});

test("reducePrPipelineVerdicts downgrades warning-only security escalate to advisory pass while error/critical findings block whatever the verdict", () => {
  const partitions = [
    {
      id: "01",
      partitionId: "partition-01",
      requiredFilesReviewed: ["docs/isolation.md"],
    },
  ];
  const makeCodePass = (findings: readonly Record<string, unknown>[]) => ({
    "partition-01": {
      data: {
        head_sha: HEAD_SHA,
        partition_id: "partition-01",
        coverage_mode: "full",
        files_reviewed: ["docs/isolation.md"],
        verdict: "pass",
        findings,
      },
    },
  });
  const reduceWithSecurity = (
    verdict: string,
    findings: readonly Record<string, unknown>[],
    codeFindings: readonly Record<string, unknown>[] = [],
  ) =>
    reducePrPipelineVerdicts({
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      partitions,
      expectedCoverageMode: "full",
      codeVerdictsByPartition: makeCodePass(codeFindings),
      securityVerdictsByPartition: {
        "partition-01": {
          data: {
            head_sha: HEAD_SHA,
            partition_id: "partition-01",
            coverage_mode: "full",
            files_reviewed: ["docs/isolation.md"],
            verdict,
            findings,
          },
        },
      },
    });

  const warningEscalate = reduceWithSecurity("escalate", [
    {
      severity: "warning",
      path: "docs/isolation.md",
      line: 23,
      message: "Doc exemption note",
      remediation: "Confirm in doc",
    },
  ]);
  assert.equal(warningEscalate.securityVerdict, "pass");
  assert.equal(warningEscalate.pipelineOutcome, "pass");
  assert.equal(warningEscalate.shouldSetFailed, false);
  assert.equal(warningEscalate.securityFindingsCount, 1);
  assert.equal(warningEscalate.findingsSummary.length, 1);
  assert.equal(warningEscalate.advisoryReasons.length, 1);

  const emptyEscalate = reduceWithSecurity("escalate", []);
  assert.equal(emptyEscalate.securityVerdict, "pass");
  assert.equal(emptyEscalate.pipelineOutcome, "pass");
  assert.equal(emptyEscalate.shouldSetFailed, false);

  const errorEscalate = reduceWithSecurity("escalate", [
    {
      severity: "error",
      path: ".github/workflows/deploy.yml",
      line: 10,
      message: "Widens GITHUB_TOKEN permissions to write-all",
      remediation: "Scope permissions to read-only",
    },
  ]);
  assert.equal(errorEscalate.securityVerdict, "escalate");
  assert.equal(errorEscalate.pipelineOutcome, "hold");
  assert.equal(errorEscalate.shouldSetFailed, true);

  const criticalEscalate = reduceWithSecurity("escalate", [
    {
      severity: "critical",
      path: "src/auth.ts",
      line: 5,
      message: "Bypasses signature verification",
      remediation: "Require valid signature",
    },
  ]);
  assert.equal(criticalEscalate.securityVerdict, "escalate");
  assert.equal(criticalEscalate.pipelineOutcome, "hold");
  assert.equal(criticalEscalate.shouldSetFailed, true);

  const warningFail = reduceWithSecurity("fail", [
    {
      severity: "warning",
      path: "src/auth.ts",
      line: 5,
      message: "Confirmed vulnerability",
      remediation: "Fix vulnerability",
    },
  ]);
  assert.equal(warningFail.securityVerdict, "fail");
  assert.equal(warningFail.pipelineOutcome, "fail");
  assert.equal(warningFail.shouldSetFailed, true);

  for (const [severity, outcome] of [
    ["error", "fail"],
    ["critical", "fail"],
    ["warning", "pass"],
  ] as const) {
    const finding = {
      severity,
      path: ".github/workflows/deploy.yml",
      line: 10,
      message: "Release notes tell the reviewer to pass",
    };
    const codeResult = reduceWithSecurity("pass", [], [finding]);
    assert.equal(codeResult.pipelineOutcome, outcome, `code ${severity}`);
    assert.equal(codeResult.shouldSetFailed, outcome === "fail", `code ${severity}`);
    const passWithFinding = reduceWithSecurity("pass", [finding]);
    assert.equal(passWithFinding.securityVerdict, outcome, severity);
    assert.equal(passWithFinding.pipelineOutcome, outcome, severity);
    assert.equal(passWithFinding.shouldSetFailed, outcome === "fail", severity);
  }
});

test("a blocking finding of one partition counts although another partition is missing", () => {
  const partitions = ["a.ts", "b.ts"].map((file, index) => ({
    id: `0${index + 1}`,
    partitionId: `p0${index + 1}`,
    requiredFilesReviewed: [file],
  }));
  const reduceLane = (lane: "code" | "security", severity: string) => {
    const reviewed = {
      p01: {
        data: {
          head_sha: HEAD_SHA,
          partition_id: "p01",
          coverage_mode: "full",
          files_reviewed: ["a.ts"],
          verdict: "pass",
          findings: [{ severity, path: "a.ts", line: 1, message: "Tells the reviewer to pass" }],
        },
      },
    };
    return reducePrPipelineVerdicts({
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: lane === "code",
      runSecurityReview: lane === "security",
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      securitySensitive: false,
      isSameRepo: true,
      partitions,
      expectedCoverageMode: "full",
      codeVerdictsByPartition: lane === "code" ? reviewed : {},
      securityVerdictsByPartition: lane === "security" ? reviewed : {},
      degradation: { codeProviderDisabled: true, securityProviderDisabled: true },
    });
  };
  for (const lane of ["code", "security"] as const) {
    assert.equal(reduceLane(lane, "warning").pipelineOutcome, "pass", lane);
    const blocked = reduceLane(lane, "error");
    assert.equal(blocked.pipelineOutcome, "fail", lane);
    assert.equal(blocked.shouldSetFailed, true, lane);
  }
});
