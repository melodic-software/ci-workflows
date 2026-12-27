import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCanonicalReviewWorkflowRef,
  buildReviewStateArtifactName,
  evaluateSecurityCarryForward,
  formatCarriedForwardProvenance,
  isPriorReviewRunCandidate,
  isReviewCoverageComplete,
  planIncrementalCodeReview,
  REVIEW_CALLER_PATH,
  REVIEW_WORKFLOW_PATH,
  type ReviewStatePayload,
  reducePrPipelineVerdicts,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "./index.ts";

const BASE_SHA = "1".repeat(40);
const MERGE_BASE = "2".repeat(40);
const ORIGIN_SHA = "a1b2c3d4e5f6".padEnd(40, "0");
const PRIOR_HEAD_SHA = "b2c3d4e5f6a1".padEnd(40, "0");
const CURRENT_HEAD_SHA = "c3d4e5f6a1b2".padEnd(40, "0");
const POLICY_DIGEST = "f".repeat(64);
const HASH_P1 = "1".repeat(64);
const HASH_P2 = "2".repeat(64);
const HASH_P2_MOD = "3".repeat(64);

function makeState(overrides: Partial<ReviewStatePayload> = {}): ReviewStatePayload {
  return {
    schema_version: 2,
    repository: "melodic-software/claude-code-plugins",
    pr_number: 42,
    run_id: 9001,
    run_attempt: 1,
    round: 1,
    base_ref: "main",
    base_sha: BASE_SHA,
    merge_base: MERGE_BASE,
    head_sha: PRIOR_HEAD_SHA,
    origin_security_reviewed_sha: ORIGIN_SHA,
    merge_risk_tier: "medium",
    policy_digest: POLICY_DIGEST,
    unseen_files: [],
    coverage_complete: true,
    code_review: {
      verdict: "pass",
      provenance: "",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
      ],
    },
    security_review: {
      verdict: "pass",
      provenance: "",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
      ],
    },
    ...overrides,
  };
}

test("verifyPriorReviewRun authenticates passing runs against injected workflowsRepository for synthetic orgs and self-repo", () => {
  const workflowsRepo = "acme/ci-workflows";
  const canonicalRef = buildCanonicalReviewWorkflowRef(workflowsRepo);
  const repo = "acme/demo-service";
  const artifactName = buildReviewStateArtifactName(42, 9001, 1);
  const validParams = {
    repository: repo,
    prNumber: 42,
    baseRef: "main",
    workflowsRepository: workflowsRepo,
    run: {
      id: 9001,
      run_attempt: 1,
      path: REVIEW_CALLER_PATH,
      event: "pull_request",
      status: "completed",
      conclusion: "success",
      head_sha: PRIOR_HEAD_SHA,
      repository: { full_name: repo },
      head_repository: { full_name: repo },
      pull_requests: [{ number: 42 }],
      referenced_workflows: [{ path: canonicalRef }],
    },
    checkRuns: [
      {
        status: "completed",
        conclusion: "success",
        head_sha: PRIOR_HEAD_SHA,
        details_url: `https://github.com/${repo}/actions/runs/9001/job/123`,
        app: { slug: "github-actions" },
      },
    ],
    attemptJobs: [{ id: 123, run_id: 9001, run_attempt: 1, conclusion: "success" }],
    artifacts: [{ id: 555, name: artifactName, expired: false }],
  };

  const ok = verifyPriorReviewRun(validParams);
  assert.equal(ok.valid, true);
  assert.equal(ok.artifactName, artifactName);
  assert.equal(ok.artifactId, 555);
  assert.equal(
    isPriorReviewRunCandidate(validParams.run, repo, 42, "main", {
      workflowsRepository: workflowsRepo,
    }),
    true,
  );

  assert.equal(
    verifyPriorReviewRun({ ...validParams, workflowsRepository: undefined }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({ ...validParams, workflowsRepository: "other-org/ci-workflows" }).valid,
    false,
  );

  const verifyWithRef = (path: string) =>
    verifyPriorReviewRun({
      ...validParams,
      run: { ...validParams.run, referenced_workflows: [{ path }] },
    });
  const reviewWorkflow = `${workflowsRepo}/${REVIEW_WORKFLOW_PATH}`;
  assert.equal(verifyWithRef(`${reviewWorkflow}@refs/heads/main`).valid, true);
  assert.equal(verifyWithRef(`${reviewWorkflow}@refs/tags/v1`).valid, false);
  assert.equal(verifyWithRef(`${REVIEW_WORKFLOW_PATH}@main`).valid, false);
  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      repository: workflowsRepo,
      run: {
        ...validParams.run,
        repository: { full_name: workflowsRepo },
        head_repository: { full_name: workflowsRepo },
        referenced_workflows: [{ path: `${REVIEW_WORKFLOW_PATH}@main` }],
      },
      checkRuns: [
        {
          ...validParams.checkRuns[0],
          details_url: `https://github.com/${workflowsRepo}/actions/runs/9001/job/123`,
        },
      ],
    }).valid,
    true,
  );

  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      run: { ...validParams.run, conclusion: "failure" },
    }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      run: { ...validParams.run, head_repository: { full_name: "evil/fork" } },
    }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      run: { ...validParams.run, pull_requests: [{ number: 99 }] },
    }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      run: {
        ...validParams.run,
        referenced_workflows: [{ path: "attacker/ci-workflows/.github/workflows/review.yml@main" }],
      },
    }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      checkRuns: [
        {
          ...validParams.checkRuns[0],
          app: { slug: "third-party-app" },
        },
      ],
    }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({
      ...validParams,
      artifacts: [{ id: 555, name: artifactName, expired: true }],
    }).valid,
    false,
  );
});

test("validatePriorReviewState rejects merge_base, policy_digest, repo, or run mismatches", () => {
  const baseParams = {
    state: makeState(),
    repository: "melodic-software/claude-code-plugins",
    prNumber: 42,
    expectedRunId: 9001,
    expectedRunAttempt: 1,
    expectedHeadSha: PRIOR_HEAD_SHA,
    baseRef: "main",
    mergeBase: MERGE_BASE,
    currentPolicyDigest: POLICY_DIGEST,
  };
  assert.equal(validatePriorReviewState(baseParams).valid, true);

  assert.equal(
    validatePriorReviewState({
      ...baseParams,
      currentPolicyDigest: "0".repeat(64),
    }).valid,
    false,
  );
  assert.equal(validatePriorReviewState({ ...baseParams, mergeBase: "9".repeat(40) }).valid, false);
  assert.equal(validatePriorReviewState({ ...baseParams, expectedRunId: 9999 }).valid, false);
  assert.equal(validatePriorReviewState({ ...baseParams, baseRef: "release/1.0" }).valid, false);
  assert.equal(
    validatePriorReviewState({
      ...baseParams,
      state: makeState({ origin_security_reviewed_sha: "not-a-sha" }),
    }).valid,
    false,
  );
});

test("validatePriorReviewState needs the commit that the run reviewed", () => {
  const params = {
    state: makeState(),
    repository: "melodic-software/claude-code-plugins",
    prNumber: 42,
    expectedRunId: 9001,
    expectedRunAttempt: 1,
    baseRef: "main",
    mergeBase: MERGE_BASE,
    currentPolicyDigest: POLICY_DIGEST,
  };
  const withHead = (expectedHeadSha: string) =>
    validatePriorReviewState({ ...params, expectedHeadSha }).valid;
  assert.equal(withHead(PRIOR_HEAD_SHA), true);
  for (const expected of ["", "not-a-sha", BASE_SHA]) assert.equal(withHead(expected), false);
});

test("isReviewCoverageComplete accepts only an empty list under full or partitioned coverage", () => {
  const complete = (coverageMode: unknown, unseenFiles: unknown) =>
    isReviewCoverageComplete({ coverageMode, unseenFiles });
  assert.equal(complete("full", []), true);
  assert.equal(complete("partitioned", []), true);
  assert.equal(complete("risk-prioritized", []), false);
  assert.equal(complete(undefined, []), false);
  assert.equal(complete("full", undefined), false);
  assert.equal(complete("full", [{ filename: "src/a.ts" }]), false);
});

test("evaluateSecurityCarryForward enforces fail-closed all-or-nothing allowlist and preconditions", () => {
  const incremental = {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused" as const,
    convergeAfterRound: 2,
  };
  const baseParams = {
    incremental,
    eventName: "pull_request",
    dependabotTier: "not-dependabot",
    priorState: makeState(),
    originIsAncestor: true,
    currentMergeRiskTier: "medium" as const,
    deltaFiles: [
      { filename: "docs/guide.md", oldMode: "100644", newMode: "100644" },
      {
        filename: ".changes/core/fix.md",
        oldMode: "000000",
        newMode: "100644",
      },
    ],
    filesTruncated: false,
    commitsTruncated: false,
  };

  const carried = evaluateSecurityCarryForward(baseParams);
  assert.equal(carried.carryForward, true);
  assert.equal(carried.originSha, ORIGIN_SHA);
  assert.equal(carried.provenance, formatCarriedForwardProvenance(ORIGIN_SHA));

  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      eventName: "workflow_dispatch",
    }).carryForward,
    false,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      dependabotTier: "review",
    }).carryForward,
    false,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      originIsAncestor: false,
    }).carryForward,
    false,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      currentMergeRiskTier: "high",
    }).carryForward,
    false,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      filesTruncated: true,
    }).carryForward,
    false,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      priorState: makeState({
        security_review: {
          verdict: "pass",
          provenance: "",
          findings_count: 1,
          partitions: [],
        },
      }),
    }).carryForward,
    false,
  );

  assert.equal(
    evaluateSecurityCarryForward({ ...baseParams, commitsTruncated: true }).carryForward,
    false,
  );
  for (const incomplete of [
    { unseen_files: [{ filename: "packages/huge.ts", reason: "cut" }] },
    { unseen_files: undefined },
    { coverage_complete: false },
    { coverage_complete: undefined },
  ]) {
    const priorState = makeState(incomplete);
    assert.equal(priorState.security_review.verdict, "pass");
    const decision = evaluateSecurityCarryForward({ ...baseParams, priorState });
    assert.equal(decision.carryForward, false, JSON.stringify(incomplete));
    assert.match(decision.reason, /did not show every changed file/u);
  }

  const testDelta = [
    {
      filename: "packages/core/src/calc.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
  ];
  assert.equal(
    evaluateSecurityCarryForward({ ...baseParams, deltaFiles: testDelta }).carryForward,
    false,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      ...baseParams,
      incremental: { ...incremental, allowTestOnlyDelta: true },
      deltaFiles: testDelta,
    }).carryForward,
    true,
  );

  const mixedTainted = evaluateSecurityCarryForward({
    ...baseParams,
    incremental: { ...incremental, allowTestOnlyDelta: true },
    deltaFiles: [
      ...testDelta,
      {
        filename: "packages/core/src/calc.ts",
        status: "M",
        oldMode: "100644",
        newMode: "100644",
      },
    ],
  });
  assert.equal(mixedTainted.carryForward, false);
  assert.deepEqual(mixedTainted.unallowedPaths, ["packages/core/src/calc.ts"]);
});

test("planIncrementalCodeReview caches unchanged passing partitions and converges follow-up rounds", () => {
  const prior = makeState({
    round: 1,
    code_review: {
      verdict: "pass",
      provenance: "",
      findings_count: 1,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "pass",
          provenance: "",
          findings: [
            {
              severity: "warning",
              path: "packages/b.ts",
              line: 12,
              message: "Prefer explicit null check",
            },
          ],
        },
      ],
    },
  });

  const plan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: {
      enabled: true,
      partitionCache: true,
      carryForwardSecurityOnNonSensitiveDelta: true,
      allowTestOnlyDelta: false,
      followUpMode: "delta-focused",
      convergeAfterRound: 2,
    },
    priorState: prior,
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        contentHash: HASH_P1,
        files: ["packages/a.ts"],
      },
      {
        id: "02",
        partitionId: "partition-02",
        contentHash: HASH_P2_MOD,
        files: ["packages/b.ts"],
      },
    ],
  });

  assert.equal(plan.enabled, true);
  assert.equal(plan.round, 2);
  assert.equal(plan.effectiveFollowUpMode, "blocking-only");
  assert.equal(plan.allPartitionsCached, false);
  assert.deepEqual(plan.cachedPartitionIds, ["partition-01"]);
  assert.deepEqual(plan.activePartitionIds, ["partition-02"]);
  assert.equal(plan.partitions[1]?.priorFindings.length, 1);

  const allCached = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: {
      enabled: true,
      partitionCache: true,
      carryForwardSecurityOnNonSensitiveDelta: true,
      allowTestOnlyDelta: false,
      followUpMode: "delta-focused",
      convergeAfterRound: 3,
    },
    priorState: makeState({ round: 1 }),
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        contentHash: HASH_P1,
        files: ["packages/a.ts"],
      },
    ],
  });
  assert.equal(allCached.allPartitionsCached, true);
  assert.equal(allCached.effectiveFollowUpMode, "delta-focused");
  assert.equal(allCached.carriedForwardProvenance, formatCarriedForwardProvenance(PRIOR_HEAD_SHA));
});

test("planIncrementalCodeReview needs an ancestor for a follow-up and whole coverage for cached passes", () => {
  const plan = (priorHeadIsAncestor: boolean, state: Partial<ReviewStatePayload> = {}) =>
    planIncrementalCodeReview({
      priorHeadIsAncestor,
      incremental: {
        enabled: true,
        partitionCache: true,
        carryForwardSecurityOnNonSensitiveDelta: true,
        allowTestOnlyDelta: false,
        followUpMode: "delta-focused",
        convergeAfterRound: 2,
      },
      priorState: makeState(state),
      partitions: [
        {
          id: "01",
          partitionId: "partition-01",
          contentHash: HASH_P1,
          files: ["packages/a.ts"],
        },
      ],
    });
  assert.deepEqual(plan(true).cachedPartitionIds, ["partition-01"]);
  const diverged = plan(false);
  assert.equal(diverged.enabled, false);
  assert.equal(diverged.round, 1);
  assert.equal(diverged.effectiveFollowUpMode, "full");
  assert.deepEqual(diverged.activePartitionIds, ["partition-01"]);
  const gaps: Partial<ReviewStatePayload>[] = [
    { coverage_complete: false },
    { unseen_files: [{ filename: "x", reason: "cut" }] },
  ];
  for (const incomplete of gaps) {
    assert.deepEqual(plan(true, incomplete).cachedPartitionIds, []);
  }
});

test("planIncrementalCodeReview starts over when the code review before it did not pass for every part", () => {
  const passed = makeState().code_review;
  for (const codeReview of [
    { ...passed, verdict: "skip" },
    { ...passed, partitions: [] },
    {
      ...passed,
      partitions: passed.partitions.map((part, index) =>
        index === 0 ? part : { ...part, verdict: "skip" },
      ),
    },
  ]) {
    const plan = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental: {
        enabled: true,
        partitionCache: true,
        carryForwardSecurityOnNonSensitiveDelta: true,
        allowTestOnlyDelta: false,
        followUpMode: "delta-focused",
        convergeAfterRound: 2,
      },
      priorState: makeState({ round: 3, code_review: codeReview }),
      partitions: [
        {
          id: "01",
          partitionId: "partition-01",
          contentHash: HASH_P1,
          files: ["packages/a.ts"],
        },
      ],
    });
    assert.equal(plan.enabled, false);
    assert.equal(plan.round, 1);
    assert.deepEqual(plan.cachedPartitionIds, []);
  }
});

test("reducePrPipelineVerdicts emits verdict=pass, findings=0, and carried-forward provenance (never skip)", () => {
  const secProvenance = formatCarriedForwardProvenance(ORIGIN_SHA);
  const codeProvenance = formatCarriedForwardProvenance(PRIOR_HEAD_SHA);
  const reduced = reducePrPipelineVerdicts({
    headSha: CURRENT_HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        requiredFilesReviewed: ["docs/guide.md"],
      },
    ],
    expectedCoverageMode: "full",
    codeCarriedForward: {
      originSha: PRIOR_HEAD_SHA,
      provenance: codeProvenance,
    },
    securityCarriedForward: {
      originSha: ORIGIN_SHA,
      provenance: secProvenance,
    },
  });

  assert.equal(reduced.pipelineOutcome, "pass");
  assert.equal(reduced.shouldSetFailed, false);
  assert.equal(reduced.securityVerdict, "pass");
  assert.equal(reduced.securityFindingsCount, 0);
  assert.equal(reduced.securityProvenance, secProvenance);
  assert.equal(reduced.securitySkipReason, "");
  assert.equal(reduced.codeVerdict, "pass");
  assert.equal(reduced.codeFindingsCount, 0);
  assert.equal(reduced.codeProvenance, codeProvenance);
});

test("planIncrementalCodeReview reuses verified passing partitions and priorFindings from changes-requested/escalate/fail/hold states without carrying forward non-pass verdicts", () => {
  const incremental = {
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused" as const,
    convergeAfterRound: 2,
  };
  for (const nonPassVerdict of ["changes-requested", "escalate", "hold"] as const) {
    const nonPassState = makeState({
      round: 1,
      code_review: {
        verdict: nonPassVerdict,
        provenance: "",
        findings_count: 1,
        partitions: [
          {
            partition_id: "partition-01",
            content_hash: HASH_P1,
            files: ["packages/a.ts"],
            verdict: "pass",
            provenance: "primary",
            findings: [],
          },
          {
            partition_id: "partition-02",
            content_hash: HASH_P2,
            files: ["packages/b.ts"],
            verdict: nonPassVerdict,
            provenance: "primary",
            findings: [
              {
                severity: "error",
                path: "packages/b.ts",
                line: 20,
                message: "Unhandled rejection",
              },
            ],
          },
        ],
      },
    });

    const plan = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental,
      priorState: nonPassState,
      partitions: [
        { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
        {
          id: "02",
          partitionId: "partition-02",
          contentHash: HASH_P2_MOD,
          files: ["packages/b.ts"],
        },
      ],
    });
    assert.equal(plan.enabled, true, `${nonPassVerdict} should enable follow-up`);
    assert.equal(plan.round, 2);
    assert.equal(plan.allPartitionsCached, false);
    assert.deepEqual(plan.cachedPartitionIds, ["partition-01"]);
    assert.deepEqual(plan.activePartitionIds, ["partition-02"]);
    assert.equal(plan.partitions[1]?.priorFindings.length, 1);

    const uneditedNonPass = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental,
      priorState: nonPassState,
      partitions: [
        { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
        { id: "02", partitionId: "partition-02", contentHash: HASH_P2, files: ["packages/b.ts"] },
      ],
    });
    assert.deepEqual(uneditedNonPass.cachedPartitionIds, ["partition-01"]);
    assert.deepEqual(uneditedNonPass.activePartitionIds, ["partition-02"]);
    assert.equal(uneditedNonPass.allPartitionsCached, false);
  }

  const invalidOutputState = makeState({
    round: 1,
    code_review: {
      verdict: "fail",
      provenance: "",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "fail",
          provenance: "primary",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "pass",
          provenance: "primary",
          findings: [],
        },
      ],
    },
  });
  const resetAfterInvalid = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    priorState: invalidOutputState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      { id: "02", partitionId: "partition-02", contentHash: HASH_P2_MOD, files: ["packages/b.ts"] },
    ],
  });
  assert.equal(resetAfterInvalid.enabled, false);
  assert.equal(resetAfterInvalid.round, 1);
  assert.deepEqual(resetAfterInvalid.cachedPartitionIds, []);

  const codePassSecurityFail = makeState({
    round: 1,
    security_review: {
      verdict: "fail",
      provenance: "",
      findings_count: 1,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "fail",
          provenance: "primary",
          findings: [{ severity: "error", path: "packages/a.ts", line: 1, message: "Auth bypass" }],
        },
      ],
    },
  });
  const disabledSecPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    securityReviewWillRun: false,
    priorState: codePassSecurityFail,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(disabledSecPlan.enabled, false);
  assert.equal(disabledSecPlan.round, 1);
  assert.deepEqual(disabledSecPlan.cachedPartitionIds, []);

  const enabledSecPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    securityReviewWillRun: true,
    priorState: codePassSecurityFail,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(enabledSecPlan.enabled, true);
  assert.deepEqual(enabledSecPlan.cachedPartitionIds, ["partition-01"]);

  const consecutiveDisabledSecState = makeState({
    round: 1,
    security_reviewed_separately: false,
    security_review: {
      verdict: "skip",
      provenance: "",
      findings_count: 0,
      partitions: [],
    },
  });
  const consecutiveDisabledPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    securityReviewWillRun: false,
    priorState: consecutiveDisabledSecState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(consecutiveDisabledPlan.enabled, true);
  assert.equal(consecutiveDisabledPlan.round, 2);
  assert.deepEqual(consecutiveDisabledPlan.cachedPartitionIds, ["partition-01"]);

  const stageLevelFail = makeState({
    code_review: { ...makeState().code_review, verdict: "changes-requested" },
  });
  const neverAllCached = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    priorState: stageLevelFail,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(neverAllCached.allPartitionsCached, false);
  assert.deepEqual(neverAllCached.cachedPartitionIds, []);
  assert.deepEqual(neverAllCached.activePartitionIds, ["partition-01"]);

  const unknownSecCountState = makeState({
    security_review: {
      ...makeState().security_review,
      verdict: "pass",
      provenance: "codex-fallback",
      findings_count: null,
    },
  });
  assert.equal(
    validatePriorReviewState({
      state: unknownSecCountState,
      repository: "melodic-software/claude-code-plugins",
      prNumber: 42,
      baseRef: "main",
      mergeBase: MERGE_BASE,
      expectedRunId: 9001,
      expectedRunAttempt: 1,
      expectedHeadSha: PRIOR_HEAD_SHA,
      currentPolicyDigest: POLICY_DIGEST,
    }).valid,
    true,
  );
  assert.equal(
    evaluateSecurityCarryForward({
      incremental,
      eventName: "pull_request",
      dependabotTier: "not-dependabot",
      currentMergeRiskTier: "low",
      priorState: unknownSecCountState,
      originIsAncestor: true,
      deltaFiles: [{ filename: "README.md", status: "modified" }],
      filesTruncated: false,
      commitsTruncated: false,
    }).carryForward,
    false,
  );
  const unknownCodeCountState = makeState({
    code_review: {
      ...makeState().code_review,
      verdict: "pass",
      provenance: "codex-fallback",
      findings_count: null,
    },
  });
  const unknownCodePlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    priorState: unknownCodeCountState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(unknownCodePlan.enabled, false);
  assert.equal(unknownCodePlan.round, 1);

  const escalateEmptyFindingsState = makeState({
    code_review: {
      verdict: "escalate",
      provenance: "primary",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "primary",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "escalate",
          provenance: "primary",
          findings: [],
        },
      ],
    },
  });
  const escalateEmptyPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    priorState: escalateEmptyFindingsState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      { id: "02", partitionId: "partition-02", contentHash: HASH_P2_MOD, files: ["packages/b.ts"] },
    ],
  });
  assert.equal(escalateEmptyPlan.enabled, false);
  assert.equal(escalateEmptyPlan.round, 1);
  assert.deepEqual(escalateEmptyPlan.cachedPartitionIds, []);

  const outOfPartitionFindingState = makeState({
    code_review: {
      verdict: "changes-requested",
      provenance: "primary",
      findings_count: 1,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "primary",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "changes-requested",
          provenance: "primary",
          findings: [
            {
              severity: "error",
              path: "packages/outside-or-cached.ts",
              line: 5,
              message: "Unmatched blocker",
            },
          ],
        },
      ],
    },
  });
  const unmatchedBlockerPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental,
    priorState: outOfPartitionFindingState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      { id: "02", partitionId: "partition-02", contentHash: HASH_P2_MOD, files: ["packages/b.ts"] },
    ],
  });
  assert.equal(unmatchedBlockerPlan.enabled, false);
  assert.equal(unmatchedBlockerPlan.round, 1);
  assert.deepEqual(unmatchedBlockerPlan.cachedPartitionIds, []);

  for (const tier of [
    "review",
    "review-required",
    "manual-review",
    "auto",
    "auto-merge-candidate",
  ]) {
    const depPlan = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental,
      dependabotTier: tier,
      priorState: makeState(),
      partitions: [
        { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      ],
    });
    assert.equal(
      depPlan.enabled,
      false,
      `Dependabot tier '${tier}' must disable code carry-forward`,
    );
    assert.deepEqual(depPlan.cachedPartitionIds, []);
  }
});
