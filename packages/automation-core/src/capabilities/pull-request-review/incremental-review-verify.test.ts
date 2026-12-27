import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCanonicalReviewWorkflowRef,
  buildReviewNonPassStateArtifactName,
  buildReviewStateArtifactName,
  classifyReviewRunOrigin,
  extractShaFromDisplayTitle,
  filterWorkflowRunCandidates,
  RESOLVE_CONTEXT_CHECK_NAME,
  REVIEW_CALLER_PATH,
  verifyPriorReviewRun,
} from "./index.ts";

const BASE_SHA = "1".repeat(40);
const PRIOR_HEAD_SHA = "b2c3d4e5f6a1".padEnd(40, "0");

test("classifyReviewRunOrigin classifies pr-head, base-branch-trusted, and invalid runs", () => {
  const baseRun = {
    id: 1,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    head_branch: "main",
  };
  assert.equal(classifyReviewRunOrigin({ ...baseRun, event: "pull_request" }, "main"), "pr-head");
  assert.equal(
    classifyReviewRunOrigin({ ...baseRun, event: "pull_request_target" }, "main"),
    "pr-head",
  );
  assert.equal(
    classifyReviewRunOrigin({ ...baseRun, event: "workflow_dispatch" }, "main"),
    "base-branch-trusted",
  );
  assert.equal(
    classifyReviewRunOrigin({ ...baseRun, event: "workflow_run" }, "main"),
    "base-branch-trusted",
  );
  assert.equal(
    classifyReviewRunOrigin({ ...baseRun, event: "workflow_run", head_branch: "feat/x" }, "main"),
    "invalid",
  );
  assert.equal(classifyReviewRunOrigin({ ...baseRun, event: "workflow_run" }, ""), "invalid");
  assert.equal(
    classifyReviewRunOrigin(
      { ...baseRun, event: "workflow_run", path: ".github/workflows/other.yml" },
      "main",
    ),
    "invalid",
  );
  assert.equal(classifyReviewRunOrigin({ ...baseRun, event: "push" }, "main"), "invalid");
});

test("filterWorkflowRunCandidates pre-filters workflow_run display_title SHAs before slicing and falls back cleanly", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const shaOther = "9".repeat(40);
  assert.equal(extractShaFromDisplayTitle(`PR review ${shaA}`), shaA);
  assert.equal(extractShaFromDisplayTitle(`Dependabot review ${shaA.toUpperCase()}`), shaA);
  assert.equal(extractShaFromDisplayTitle("On Pull Request Review"), "");

  const otherRuns = Array.from({ length: 10 }, (_, idx) => ({
    id: 200 + idx,
    run_attempt: 1,
    display_title: `PR review ${shaOther}`,
  }));
  const matchingRun = { id: 150, run_attempt: 1, display_title: `PR review ${shaA}` };
  const legacyNoShaRun = { id: 180, run_attempt: 1, display_title: "On Pull Request Review" };

  const filtered = filterWorkflowRunCandidates(
    [...otherRuns, legacyNoShaRun, matchingRun],
    new Set([shaA, shaB]),
    2,
  );
  assert.deepEqual(
    filtered.map((r) => r.id),
    [150, 180],
  );

  const fallbackAll = filterWorkflowRunCandidates([...otherRuns, matchingRun], new Set(), 2);
  assert.deepEqual(
    fallbackAll.map((r) => r.id),
    [209, 208],
  );
});

test("verifyPriorReviewRun supports workflow_run pass-state and non-pass-state artifacts with strict separation", () => {
  const workflowsRepo = "acme/ci-workflows";
  const canonicalRef = buildCanonicalReviewWorkflowRef(workflowsRepo);
  const repo = "acme/standards";
  const passArtifact = buildReviewStateArtifactName(42, 9101, 1);
  const nonPassArtifact = buildReviewNonPassStateArtifactName(42, 9102, 1);

  const baseWorkflowRun = {
    id: 9101,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    event: "workflow_run",
    head_branch: "main",
    display_title: `PR review ${PRIOR_HEAD_SHA}`,
    status: "completed",
    conclusion: "success",
    head_sha: BASE_SHA,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    pull_requests: [],
    referenced_workflows: [{ path: canonicalRef }],
  };
  const resolveCheck = (runId: number, name = RESOLVE_CONTEXT_CHECK_NAME) => ({
    name,
    status: "completed",
    conclusion: "success",
    head_sha: BASE_SHA,
    details_url: `https://github.com/${repo}/actions/runs/${runId}/job/1`,
    app: { slug: "github-actions" },
  });

  const passOk = verifyPriorReviewRun({
    repository: repo,
    prNumber: 42,
    baseRef: "main",
    workflowsRepository: workflowsRepo,
    run: baseWorkflowRun,
    checkRuns: [resolveCheck(9101)],
    artifacts: [{ id: 10, name: passArtifact, expired: false }],
  });
  assert.equal(passOk.valid, true);
  assert.equal(passOk.artifactKind, "pass-state");
  assert.equal(passOk.artifactName, passArtifact);

  const wrongCheck = verifyPriorReviewRun({
    repository: repo,
    prNumber: 42,
    baseRef: "main",
    workflowsRepository: workflowsRepo,
    run: baseWorkflowRun,
    checkRuns: [resolveCheck(9101, "Resolve Review Trigger / Resolve Workflow Run Review")],
    artifacts: [{ id: 10, name: passArtifact, expired: false }],
  });
  assert.equal(wrongCheck.valid, false);

  const failRun = { ...baseWorkflowRun, id: 9102, conclusion: "failure" };
  const nonPassOk = verifyPriorReviewRun({
    repository: repo,
    prNumber: 42,
    baseRef: "main",
    workflowsRepository: workflowsRepo,
    run: failRun,
    checkRuns: [resolveCheck(9102)],
    artifacts: [{ id: 11, name: nonPassArtifact, expired: false }],
  });
  assert.equal(nonPassOk.valid, true);
  assert.equal(nonPassOk.artifactKind, "non-pass-state");
  assert.equal(nonPassOk.artifactName, nonPassArtifact);

  assert.equal(
    verifyPriorReviewRun({
      repository: repo,
      prNumber: 42,
      baseRef: "main",
      workflowsRepository: workflowsRepo,
      run: failRun,
      checkRuns: [resolveCheck(9102)],
      artifacts: [{ id: 12, name: buildReviewStateArtifactName(42, 9102, 1), expired: false }],
    }).valid,
    false,
  );
  assert.equal(
    verifyPriorReviewRun({
      repository: repo,
      prNumber: 42,
      baseRef: "main",
      workflowsRepository: workflowsRepo,
      run: baseWorkflowRun,
      checkRuns: [resolveCheck(9101)],
      artifacts: [
        { id: 13, name: buildReviewNonPassStateArtifactName(42, 9101, 1), expired: false },
      ],
    }).valid,
    false,
  );
});
