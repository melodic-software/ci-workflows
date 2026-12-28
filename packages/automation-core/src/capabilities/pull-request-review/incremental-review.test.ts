import assert from "node:assert/strict";
import test from "node:test";

import { REVIEW_CALLER_PATH } from "#shared/code-hosting/index.ts";

import {
  BASE_SHA,
  CURRENT_HEAD_SHA,
  FOLLOW_UP_CONFIG,
  MERGE_BASE,
  makeState,
  ORIGIN_SHA,
  POLICY_DIGEST,
  PRIOR_HEAD_SHA,
} from "./incremental-review.fixture.ts";
import {
  buildCanonicalReviewWorkflowRef,
  buildReviewStateArtifactName,
  evaluateSecurityCarryForward,
  formatCarriedForwardProvenance,
  isPriorReviewRunCandidate,
  isReviewCoverageComplete,
  REVIEW_WORKFLOW_PATH,
  type ReviewStatePayload,
  reducePrPipelineVerdicts,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "./index.ts";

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

test("evaluateSecurityCarryForward refuses a pass with an unknown finding count", () => {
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
  const decide = (priorState: ReviewStatePayload) =>
    evaluateSecurityCarryForward({
      incremental: FOLLOW_UP_CONFIG,
      eventName: "pull_request",
      dependabotTier: "not-dependabot",
      currentMergeRiskTier: "low",
      priorState,
      originIsAncestor: true,
      deltaFiles: [{ filename: "README.md", status: "M", oldMode: "100644", newMode: "100644" }],
      filesTruncated: false,
      commitsTruncated: false,
    });
  assert.equal(decide(makeState()).carryForward, true);
  const refused = decide(unknownSecCountState);
  assert.equal(refused.carryForward, false);
  assert.match(refused.reason, /did not pass cleanly/u);
});
