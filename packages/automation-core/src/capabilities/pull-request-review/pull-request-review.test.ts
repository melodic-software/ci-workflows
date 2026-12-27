import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { promptOverridePath, SECTIONED_PROMPT_STAGES } from "#shared/configuration/index.ts";

import {
  AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
  assertSoundSpecVerifyArtifact,
  CODEX_CODE_REQUEST_MARKER_PREFIX,
  detectOpenPrOverlap,
  isSecuritySensitiveChange,
  planStageExecution,
  reducePrPipelineVerdicts,
  SoundnessViolationError,
  scoreMergeRisk,
  shouldSkipSecurityReview,
  shouldSkipSpecVerify,
} from "./index.ts";
import { SECURITY_PATH_PATTERN } from "./merge-risk.ts";

const HEAD_SHA = "a".repeat(40);

test("spec-verify.md documents Acceptance criteria, Done when, and complete bug-report criteria sources", () => {
  const prompt = readFileSync(path.join(import.meta.dirname, "spec-verify.md"), "utf8");
  for (const heading of [
    "Acceptance criteria",
    "Done when",
    "Steps to reproduce",
    "Expected behavior",
    "Actual behavior",
  ]) {
    assert.ok(prompt.includes(heading), `spec-verify.md must document ${heading}`);
  }
});

test("D3 shouldSkipSpecVerify short-circuits missing linked-issue criteria before NEVER_SKIP_SPEC_PATTERNS", () => {
  const workflowFiles = [
    { filename: ".github/workflows/ci.yml" },
    { filename: "AGENTS.md" },
    {
      filename: "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
    },
  ];

  const skipMissingBool = shouldSkipSpecVerify({
    files: workflowFiles,
    hasLinkedIssueCriteria: false,
  });
  assert.equal(skipMissingBool.skip, true);
  assert.equal(skipMissingBool.verdict, "skip");

  const skipZeroCount = shouldSkipSpecVerify({
    files: workflowFiles,
    linkedIssueCriteriaCount: 0,
  });
  assert.equal(skipZeroCount.skip, true);

  const requireWhenPresent = shouldSkipSpecVerify({
    files: workflowFiles,
    hasLinkedIssueCriteria: true,
    linkedIssueCriteriaCount: 2,
  });
  assert.equal(requireWhenPresent.skip, false);
  assert.equal(requireWhenPresent.unskippedPaths.length, 3);
  assert.equal(
    shouldSkipSpecVerify({
      files: [{ filename: "docs/guide.md" }],
      filesTruncated: true,
    }).skip,
    false,
  );
  const noFiles = shouldSkipSpecVerify({
    files: [],
    hasLinkedIssueCriteria: true,
    skipPaths: ["docs/*.md"],
  });
  assert.equal(noFiles.skip, false);
  assert.match(noFiles.reason, /no files/iu);

  const noSkipPaths = shouldSkipSpecVerify({
    files: [{ filename: "docs/a.md" }],
    hasLinkedIssueCriteria: true,
    skipPaths: [],
  });
  assert.equal(noSkipPaths.skip, false);
  assert.match(noSkipPaths.reason, /no skipPaths/iu);
  assert.equal(
    shouldSkipSpecVerify({
      files: [{ filename: "docs/a.md" }],
      hasLinkedIssueCriteria: true,
      skipPaths: ["docs/*.md"],
    }).skip,
    true,
  );
  assert.equal(
    shouldSkipSpecVerify({
      files: [{ filename: "docs/nested/a.md" }],
      hasLinkedIssueCriteria: true,
      skipPaths: ["docs/*.md"],
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSpecVerify({
      files: [
        { filename: "nested/dir/notes.md" },
        { filename: "docs/v1.md" },
        { filename: "changelogs/a/b.txt" },
      ],
      hasLinkedIssueCriteria: true,
      skipPaths: ["**/notes.md", "docs/??.md", "changelogs/**"],
    }).skip,
    true,
  );
});

test("scoreMergeRisk and shouldSkipSecurityReview remain strictly fail-closed", () => {
  const risk = scoreMergeRisk({
    files: [
      {
        filename: ".github/workflows/deploy.yml",
        additions: 20,
        deletions: 5,
        changes: 25,
      },
    ],
  });
  assert.equal(risk.escalateToLlm, true);
  assert.equal(risk.tier, "medium");

  const highRisk = scoreMergeRisk({
    files: [
      { filename: "src/auth.ts", additions: 5, deletions: 0, changes: 5 },
      { filename: "src/lock.ts", additions: 5, deletions: 0, changes: 5 },
    ],
    escalateOn: [],
  });
  assert.equal(highRisk.score, 55);
  assert.equal(highRisk.tier, "high");
  assert.equal(highRisk.escalateToLlm, false);

  const criticalRisk = scoreMergeRisk({
    files: [
      { filename: "src/auth.ts", additions: 5, deletions: 0, changes: 5 },
      { filename: "db/schema.sql", additions: 5, deletions: 0, changes: 5 },
      { filename: "src/lock.ts", additions: 5, deletions: 0, changes: 5 },
    ],
    escalateOn: [],
  });
  assert.equal(criticalRisk.score, 80);
  assert.equal(criticalRisk.tier, "critical");
  assert.equal(criticalRisk.escalateToLlm, true);

  const zeroOrDerivedChanges = scoreMergeRisk({
    files: [JSON.parse('{"filename":"src/app.ts","additions":300,"deletions":250}')],
  });
  assert.equal(zeroOrDerivedChanges.totalChangedLines, 550);
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "AGENTS.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "low",
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "docs/guide.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "low",
    }).skip,
    true,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [
        {
          filename: ".changes/guardrails/fix-note.md",
          oldMode: "000000",
          newMode: "100644",
        },
      ],
      mergeRiskTier: "low",
    }).skip,
    true,
  );
  for (const unsafeFile of [
    { filename: "docs/guide.md" },
    { filename: "docs/guide.md", oldMode: "", newMode: "100644" },
    { filename: "docs/guide.md", oldMode: "100644", newMode: "" },
    { filename: "docs/guide.md", oldMode: "000000", newMode: "000000" },
    { filename: "   ", oldMode: "100644", newMode: "100644" },
    { filename: "docs\\guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "docs/\0guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "/docs/guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "./docs/guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "docs/sub/../guide.md", oldMode: "100644", newMode: "100644" },
    {
      filename: "docs/conventions/pr.md",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "docs/contracts/lane.md",
      oldMode: "100644",
      newMode: "100644",
    },
    { filename: "docs/review/rules.md", oldMode: "100644", newMode: "100644" },
    ...SECTIONED_PROMPT_STAGES.map((stage) => ({
      filename: promptOverridePath(stage),
      oldMode: "100644",
      newMode: "100644",
    })),
    { filename: "docs/SECURITY.md", oldMode: "100644", newMode: "100644" },
    { filename: "docs/REVIEW.md", oldMode: "100644", newMode: "100644" },
    { filename: "src/app.ts", oldMode: "100644", newMode: "100644" },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      isBinary: true,
    },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      isSubmodule: true,
    },
    { filename: "docs/guide.md", oldMode: "120000", newMode: "100644" },
    { filename: "docs/guide.md", oldMode: "100644", newMode: "100755" },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      previousFilename: "src/app.ts",
    },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      oldFilename: "docs/old.md",
      previousFilename: "src/secret.ts",
    },
  ]) {
    assert.equal(
      shouldSkipSecurityReview({
        files: [unsafeFile],
        mergeRiskTier: "low",
      }).skip,
      false,
      JSON.stringify(unsafeFile),
    );
  }
  assert.equal(
    shouldSkipSecurityReview({
      files: [JSON.parse("null")],
      mergeRiskTier: "low",
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "docs/guide.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "low",
      filesTruncated: true,
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "docs/guide.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "medium",
    }).skip,
    false,
  );
});

test("D6 detectOpenPrOverlap warns advisories on normal overlap and escalates only on restricted paths", () => {
  const advisory = detectOpenPrOverlap({
    currentPrNumber: 10,
    changedFiles: ["src/a.ts", "src/b.ts"],
    openPrs: [
      { prNumber: 10, changedFiles: [".github/workflows/ci.yml"] },
      { prNumber: 12, changedFiles: ["src/b.ts", "src/c.ts"] },
    ],
  });
  assert.equal(advisory.hasOverlap, true);
  assert.equal(advisory.shouldEscalate, false);
  assert.equal(advisory.severity, "advisory");

  const escalated = detectOpenPrOverlap({
    currentPrNumber: 10,
    changedFiles: [
      "schemas/v1/otel-span.schema.json",
      "packages/automation-core/src/shared/kernel/types.ts",
    ],
    openPrs: [{ prNumber: 15, changedFiles: ["schemas/v1/otel-span.schema.json"] }],
  });
  assert.equal(escalated.hasOverlap, true);
  assert.equal(escalated.shouldEscalate, true);
  assert.equal(escalated.severity, "escalate");
  assert.deepEqual(escalated.restrictedOverlappingFiles, ["schemas/v1/otel-span.schema.json"]);
});

test("spec-verify soundness rejects empty criteria, missing evidence or a non-zero exit code on pass", () => {
  assert.throws(
    () =>
      assertSoundSpecVerifyArtifact(
        { head_sha: HEAD_SHA, verdict: "pass", criteria_checked: [] },
        HEAD_SHA,
      ),
    SoundnessViolationError,
  );
  assert.throws(
    () =>
      assertSoundSpecVerifyArtifact(
        {
          head_sha: HEAD_SHA,
          verdict: "pass",
          criteria_checked: [
            {
              status: "pass",
              exit_code: 0,
              proof_command: "node --test",
              evidence: "   ",
            },
          ],
        },
        HEAD_SHA,
      ),
    SoundnessViolationError,
  );
  assert.throws(
    () =>
      assertSoundSpecVerifyArtifact(
        {
          head_sha: HEAD_SHA,
          verdict: "pass",
          criteria_checked: [
            {
              status: "pass",
              exit_code: 1,
              proof_command: "node --test",
              evidence: "5 passed",
            },
          ],
        },
        HEAD_SHA,
      ),
    /carried non-zero exit_code 1/u,
  );
  const valid = assertSoundSpecVerifyArtifact(
    {
      head_sha: HEAD_SHA,
      verdict: "pass",
      criteria_checked: [
        {
          status: "pass",
          exit_code: 0,
          proof_command: "node --test",
          evidence: "5 passed",
        },
      ],
    },
    HEAD_SHA,
  );
  assert.equal(valid.verdict, "pass");
});

test("verdict reducer validates partitions cleanly and enforces spec-verify and degradation rules", () => {
  const missingEvidenceOutcome = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        requiredFilesReviewed: ["src/a.ts"],
      },
    ],
    expectedCoverageMode: "partitioned",
    codeVerdictsByPartition: {
      "partition-01": {
        data: {
          head_sha: HEAD_SHA,
          partition_id: "partition-01",
          coverage_mode: "partitioned",
          files_reviewed: ["src/a.ts"],
          verdict: "pass",
          findings: [],
        },
      },
    },
    specResult: "success",
    specArtifactData: {
      head_sha: HEAD_SHA,
      verdict: "pass",
      criteria_checked: [
        {
          status: "pass",
          exit_code: 0,
          proof_command: "node --test",
          evidence: "",
        },
      ],
    },
  });
  assert.equal(missingEvidenceOutcome.pipelineOutcome, "fail");
  assert.equal(missingEvidenceOutcome.specStatus, "fail");

  const sameRepoOff = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [],
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: { isSameRepo: true, automationDisabled: true },
  });
  assert.equal(sameRepoOff.pipelineOutcome, "pass");
  assert.equal(sameRepoOff.codeProvenance, AUTOMATION_OFF_DETERMINISTIC_PROVENANCE);
  assert.ok(CODEX_CODE_REQUEST_MARKER_PREFIX.includes("automation-codex"));
});

test("DAG planner orders sync waves deterministically", () => {
  assert.equal(
    planStageExecution({
      executionMode: "sync",
      enabledStages: ["spec-verify", "code-review"],
    }).waves.length,
    2,
  );
});

test("advisory spec-verify mode reports a spec failure without failing the verdict; enforcing and unset modes still block", () => {
  const unverifiableSpec = (specMode: string | undefined) =>
    reducePrPipelineVerdicts({
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: false,
      runSecurityReview: false,
      runSpecVerify: true,
      specEnabled: true,
      specSkip: false,
      ...(specMode === undefined ? {} : { specMode }),
      partitions: [],
      expectedCoverageMode: "full",
      specResult: "success",
      specArtifactData: {
        head_sha: HEAD_SHA,
        verdict: "fail",
        criteria_checked: [
          {
            status: "unverifiable",
            exit_code: -1,
            proof_command: "bash cc-otel.test.sh",
            evidence: "no shell",
          },
        ],
      },
    });

  const advisory = unverifiableSpec("advisory");
  assert.equal(advisory.specStatus, "fail");
  assert.equal(advisory.pipelineOutcome, "pass");
  assert.equal(advisory.shouldSetFailed, false);
  assert.equal(advisory.verifyHold, false);
  assert.deepEqual(advisory.failureReasons, []);
  assert.deepEqual(advisory.advisoryReasons, [
    "spec-verify failed criteria check (advisory: does not block)",
  ]);

  for (const blocking of [unverifiableSpec("enforcing"), unverifiableSpec(undefined)]) {
    assert.equal(blocking.specStatus, "fail");
    assert.equal(blocking.pipelineOutcome, "fail");
    assert.equal(blocking.shouldSetFailed, true);
    assert.deepEqual(blocking.failureReasons, ["spec-verify failed criteria check"]);
    assert.deepEqual(blocking.advisoryReasons, []);
  }

  const advisoryHold = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    specMode: "advisory",
    partitions: [],
    expectedCoverageMode: "full",
    specResult: "failure",
    specArtifactData: null,
  });
  assert.equal(advisoryHold.specStatus, "hold");
  assert.equal(advisoryHold.pipelineOutcome, "pass");
  assert.deepEqual(advisoryHold.advisoryReasons, [
    "spec-verify ended 'hold' (advisory: does not block)",
  ]);
});

test("advisory spec-verify mode never relaxes a code-review failure, a failed context, or a risk-prioritized hold", () => {
  const advisoryWith = (overrides: Partial<Parameters<typeof reducePrPipelineVerdicts>[0]>) =>
    reducePrPipelineVerdicts({
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: false,
      runSecurityReview: false,
      runSpecVerify: true,
      specEnabled: true,
      specSkip: false,
      specMode: "advisory",
      partitions: [],
      expectedCoverageMode: "full",
      specResult: "success",
      specArtifactData: {
        head_sha: HEAD_SHA,
        verdict: "fail",
        criteria_checked: [
          {
            status: "fail",
            exit_code: 1,
            proof_command: "node --test",
            evidence: "1 failed",
          },
        ],
      },
      ...overrides,
    });

  const codeFail = advisoryWith({
    runCodeReview: true,
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        requiredFilesReviewed: ["src/a.ts"],
      },
    ],
    expectedCoverageMode: "partitioned",
    codeVerdictsByPartition: {
      "partition-01": {
        data: {
          head_sha: HEAD_SHA,
          partition_id: "partition-01",
          coverage_mode: "partitioned",
          files_reviewed: ["src/a.ts"],
          verdict: "fail",
          findings: [],
        },
      },
    },
  });
  assert.equal(codeFail.codeVerdict, "fail");
  assert.equal(codeFail.pipelineOutcome, "fail");
  assert.equal(codeFail.shouldSetFailed, true);

  const ctxFail = advisoryWith({ ctxResult: "failure" });
  assert.equal(ctxFail.pipelineOutcome, "fail");
  assert.deepEqual(ctxFail.failureReasons, ["resolve-pr-context ended with 'failure'"]);

  const riskHold = advisoryWith({ expectedCoverageMode: "risk-prioritized" });
  assert.equal(riskHold.pipelineOutcome, "hold");
  assert.equal(riskHold.shouldSetFailed, true);
});

test("reducePrPipelineVerdicts forwards judgeProvenance from active judged stages and omits on fallback/deterministic skips", () => {
  const codeJp = {
    catalogSha: "a".repeat(40),
    resolvedModelId: "claude-opus-5-5",
    rubricHash: "1".repeat(64),
  };
  const secJp = {
    catalogSha: "b".repeat(40),
    resolvedModelId: "claude-sonnet-5-5",
    rubricHash: "2".repeat(64),
  };
  const basePartitions = [
    {
      id: "01",
      partitionId: "partition-01",
      requiredFilesReviewed: ["src/a.ts"],
    },
  ];
  const passData = {
    head_sha: HEAD_SHA,
    partition_id: "partition-01",
    coverage_mode: "full" as const,
    files_reviewed: ["src/a.ts"],
    verdict: "pass",
    findings: [],
  };

  const judged = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: basePartitions,
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {
      "partition-01": { leg: "primary", data: passData },
    },
    securityVerdictsByPartition: {
      "partition-01": { leg: "primary", data: passData },
    },
    judgeProvenanceByStage: {
      "code-review": codeJp,
      "security-review": secJp,
    },
  });
  assert.deepEqual(judged.judgeProvenance, codeJp);

  const secFallback = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: basePartitions,
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {},
    securityVerdictsByPartition: {
      "partition-01": { leg: "primary", data: passData },
    },
    isSameRepo: true,
    codexFallback: {
      codeClaudeDisabled: true,
      expectedBotUserId: 199175422,
      expectedBotLogin: "chatgpt-codex-connector[bot]",
      comments: [
        {
          id: 1,
          body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(
            {
              code_review: {
                commit_sha: HEAD_SHA,
                has_any_findings: false,
                has_unresolved_findings: false,
                status: "completed",
              },
              security_review: null,
            },
          )} -->`,
          created_at: "2026-12-16T00:00:00Z",
          user: {
            id: 199175422,
            login: "chatgpt-codex-connector[bot]",
            type: "Bot",
          },
        },
      ],
    },
    judgeProvenanceByStage: {
      "code-review": codeJp,
      "security-review": secJp,
    },
  });
  assert.equal(secFallback.codeProvenance, "codex-fallback");
  assert.deepEqual(secFallback.judgeProvenance, secJp);

  const deterministic = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: basePartitions,
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: {
      isSameRepo: true,
      automationDisabled: true,
    },
    judgeProvenanceByStage: {
      "code-review": codeJp,
    },
  });
  assert.equal(deterministic.judgeProvenance, undefined);
});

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
