import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTOMATION_OFF_DETERMINISTIC_PROVENANCE,
  CODEX_CODE_REQUEST_MARKER_PREFIX,
  planStageExecution,
  reducePrPipelineVerdicts,
} from "./index.ts";
import { HEAD_SHA } from "./pull-request-review.fixture.ts";

test("verdict reducer validates partitions cleanly and enforces spec-verify and degradation rules", () => {
  const missingEvidenceOutcome = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    securitySensitive: false,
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
    securitySensitive: false,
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
      securitySensitive: false,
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
    securitySensitive: false,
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
      securitySensitive: false,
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
