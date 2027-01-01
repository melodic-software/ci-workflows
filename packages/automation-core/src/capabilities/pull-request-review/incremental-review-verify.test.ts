import assert from "node:assert/strict";
import test from "node:test";

import {
  CI_WORKFLOWS_REPOSITORY,
  FIRST_PARTY_WORKFLOW_REFS,
  RESOLVE_CONTEXT_CHECK_NAME,
  REVIEW_CALLER_FILE,
  REVIEW_CALLER_PATH,
} from "#shared/code-hosting/index.ts";

import {
  buildCanonicalReviewWorkflowRef,
  buildReviewNonPassStateArtifactName,
  buildReviewStateArtifactName,
  classifyReviewRunOrigin,
  extractShaFromDisplayTitle,
  filterWorkflowRunCandidates,
  isBaseBranchReviewEvent,
  isPriorReviewRunCandidate,
  REVIEW_WORKFLOW_PATH,
  verifyPriorReviewRun,
} from "./index.ts";
import { parseActionsJobUrl } from "./review-run-attribution.ts";

const BASE_SHA = "1".repeat(40);
const PRIOR_HEAD_SHA = "b2c3d4e5f6a1".padEnd(40, "0");

test("prior review candidates require the canonical workflow and a matching branch or tag", () => {
  const repository = "acme/app";
  const { branch, tag } = FIRST_PARTY_WORKFLOW_REFS;
  const candidate = (path: string, ref?: string, workflowsRepository = CI_WORKFLOWS_REPOSITORY) =>
    isPriorReviewRunCandidate(
      {
        id: 1,
        run_attempt: 1,
        path: REVIEW_CALLER_PATH,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        head_sha: PRIOR_HEAD_SHA,
        repository: { full_name: repository },
        head_repository: { full_name: repository },
        referenced_workflows: [{ path, ref }],
      },
      repository,
      42,
      "main",
      { workflowsRepository },
    );
  const review = `${CI_WORKFLOWS_REPOSITORY}/${REVIEW_WORKFLOW_PATH}`;
  for (const ref of [branch, `refs/heads/${branch}`, tag, `refs/tags/${tag}`]) {
    assert.equal(candidate(`${review}@${ref}`), true, ref);
  }
  for (const ref of ["v2", "bad-tag", "feature", "evil", "refs/tags/main", "refs/heads/v1"]) {
    assert.equal(candidate(`${review}@${ref}`), false, ref);
  }
  assert.equal(candidate(`${review}@${tag}`, "refs/heads/v1"), false);
  assert.equal(candidate(`${review}@${branch}`, "refs/tags/v1"), false);
  assert.equal(candidate(`${CI_WORKFLOWS_REPOSITORY}/.github/workflows/other.yml@${tag}`), false);
  assert.equal(candidate(`${REVIEW_WORKFLOW_PATH}@${tag}`), false);
  const other = "acme/ci-workflows";
  assert.equal(candidate(`${other}/${REVIEW_WORKFLOW_PATH}@${tag}`, undefined, other), false);
});

test("classifyReviewRunOrigin classifies pr-head, base-branch-trusted, and invalid runs", () => {
  const baseRun = { id: 1, run_attempt: 1, path: REVIEW_CALLER_PATH, head_branch: "main" };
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

test("filterWorkflowRunCandidates pre-filters workflow_run display_title SHAs before slicing and drops runs that name no commit of the pull request", () => {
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
    [150],
  );
  assert.deepEqual(filterWorkflowRunCandidates([...otherRuns, matchingRun], new Set(), 2), []);
});

test("verifyPriorReviewRun supports workflow_run pass-state and non-pass-state artifacts with strict separation", () => {
  const workflowsRepo = CI_WORKFLOWS_REPOSITORY;
  const canonicalRef = buildCanonicalReviewWorkflowRef(
    workflowsRepo,
    FIRST_PARTY_WORKFLOW_REFS.tag,
  );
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

  const resolveJob = (runId: number) => ({
    id: 1,
    run_id: runId,
    run_attempt: 1,
    conclusion: "success",
  });

  const passOk = verifyPriorReviewRun({
    repository: repo,
    prNumber: 42,
    baseRef: "main",
    workflowsRepository: workflowsRepo,
    run: baseWorkflowRun,
    checkRuns: [resolveCheck(9101)],
    attemptJobs: [resolveJob(9101)],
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
    attemptJobs: [resolveJob(9101)],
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
    attemptJobs: [resolveJob(9102)],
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
      attemptJobs: [resolveJob(9102)],
      artifacts: [{ id: 12, name: buildReviewStateArtifactName(42, 9102, 1), expired: false }],
    }).valid,
    false,
  );
  const greenHoldArtifact = {
    id: 13,
    name: buildReviewNonPassStateArtifactName(42, 9101, 1),
    expired: false,
  };
  const verifyGreenRun = (artifacts: { id: number; name: string; expired: boolean }[]) =>
    verifyPriorReviewRun({
      repository: repo,
      prNumber: 42,
      baseRef: "main",
      workflowsRepository: workflowsRepo,
      run: baseWorkflowRun,
      checkRuns: [resolveCheck(9101)],
      attemptJobs: [resolveJob(9101)],
      artifacts,
    });
  const greenHold = verifyGreenRun([greenHoldArtifact]);
  assert.equal(greenHold.valid, true, "a green run that ended on hold keeps its non-pass state");
  assert.equal(greenHold.artifactKind, "non-pass-state");
  assert.equal(greenHold.artifactId, greenHoldArtifact.id);
  assert.equal(verifyGreenRun([{ ...greenHoldArtifact, expired: true }]).valid, false);
});

test("verifyPriorReviewRun needs the resolve check for a pull_request run that did not pass", () => {
  const repository = "acme/standards";
  const workflowsRepository = "acme/ci-workflows";
  const verifyWithCheck = (name: string, conclusion: "failure" | "success") =>
    verifyPriorReviewRun({
      repository,
      prNumber: 42,
      baseRef: "main",
      workflowsRepository,
      run: {
        id: 9103,
        run_attempt: 1,
        path: REVIEW_CALLER_PATH,
        event: "pull_request",
        head_branch: "feat/x",
        status: "completed",
        conclusion,
        head_sha: PRIOR_HEAD_SHA,
        repository: { full_name: repository },
        head_repository: { full_name: repository },
        pull_requests: [{ number: 42 }],
        referenced_workflows: [{ path: buildCanonicalReviewWorkflowRef(workflowsRepository) }],
      },
      checkRuns: [
        {
          name,
          status: "completed",
          conclusion: "success",
          head_sha: PRIOR_HEAD_SHA,
          details_url: `https://github.com/${repository}/actions/runs/9103/job/1`,
          app: { slug: "github-actions" },
        },
      ],
      attemptJobs: [{ id: 1, run_id: 9103, run_attempt: 1, conclusion: "success" }],
      artifacts: [
        { id: 14, name: buildReviewNonPassStateArtifactName(42, 9103, 1), expired: false },
      ],
    });
  for (const conclusion of ["failure", "success"] as const) {
    const verified = verifyWithCheck(RESOLVE_CONTEXT_CHECK_NAME, conclusion);
    assert.equal(verified.valid, true, conclusion);
    assert.equal(verified.artifactKind, "non-pass-state");
    assert.equal(verified.reviewedHeadSha, PRIOR_HEAD_SHA);
    const refused = verifyWithCheck(
      "Review Pull Request / Review Code / Primary / Agent",
      conclusion,
    );
    assert.equal(refused.valid, false, conclusion);
    assert.match(refused.reason, /no passing github-actions Resolve PR Context/u);
  }
});

test("verifyPriorReviewRun binds the check run to the run and the attempt, not to a URL that contains its number", () => {
  const repo = "acme/standards";
  const workflowsRepository = "acme/ci-workflows";
  const jobUrl = (runId: number, owner = repo) =>
    `https://github.com/${owner}/actions/runs/${runId}/job/1`;
  const verify = ({
    job = {},
    check = {},
    run = {},
  }: {
    job?: Record<string, unknown>;
    check?: Record<string, unknown>;
    run?: Record<string, unknown>;
  } = {}) =>
    verifyPriorReviewRun({
      repository: repo,
      prNumber: 42,
      baseRef: "main",
      workflowsRepository,
      run: {
        id: 9101,
        run_attempt: 2,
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
        referenced_workflows: [{ path: buildCanonicalReviewWorkflowRef(workflowsRepository) }],
        ...run,
      },
      checkRuns: [
        {
          name: RESOLVE_CONTEXT_CHECK_NAME,
          status: "completed",
          conclusion: "success",
          head_sha: BASE_SHA,
          details_url: jobUrl(9101),
          app: { slug: "github-actions" },
          ...check,
        },
      ],
      attemptJobs: [{ id: 1, run_id: 9101, run_attempt: 2, conclusion: "success", ...job }],
      artifacts: [{ id: 10, name: buildReviewStateArtifactName(42, 9101, 2), expired: false }],
    });

  const verified = verify();
  assert.equal(verified.valid, true);
  assert.equal(verified.reviewedHeadSha, PRIOR_HEAD_SHA);
  for (const [label, change] of [
    ["a job of the first attempt", { job: { run_attempt: 1 } }],
    ["a job without an attempt", { job: { run_attempt: undefined } }],
    ["a job of another run", { job: { run_id: 910 } }],
    ["a job with another id", { job: { id: 11 } }],
    ["a job that failed", { job: { conclusion: "failure" } }],
    ["a run id that starts with this one", { check: { details_url: jobUrl(91011) } }],
    ["another repository", { check: { details_url: jobUrl(9101, "acme/other") } }],
    ["a URL without a job", { check: { details_url: jobUrl(9101).replace("/job/1", "") } }],
    ["a URL with a query", { check: { details_url: `${jobUrl(1)}?x=/actions/runs/9101/job/1` } }],
    ["no URL", { check: { details_url: undefined } }],
    ["a check run of another commit", { check: { head_sha: PRIOR_HEAD_SHA } }],
    ["a title without the reviewed commit", { run: { display_title: "On Pull Request Review" } }],
    ["no title", { run: { display_title: undefined } }],
  ] as const) {
    const refused = verify(change);
    assert.equal(refused.valid, false, label);
    assert.equal(refused.reviewedHeadSha, "", label);
  }
});

test("parseActionsJobUrl reads the run and job only from a GitHub job URL", () => {
  assert.deepEqual(
    { ...parseActionsJobUrl("https://github.com/acme/app/actions/runs/12/job/34") },
    { repository: "acme/app", runId: 12, jobId: 34 },
  );
  for (const url of [null, "", "http://github.com/acme/app/actions/runs/12/job/34", "12"]) {
    assert.equal(parseActionsJobUrl(url), null);
  }
});

test("the review caller path and the base-branch events have one definition", () => {
  assert.equal(REVIEW_CALLER_PATH, `.github/workflows/${REVIEW_CALLER_FILE}`);
  assert.equal(isBaseBranchReviewEvent("workflow_dispatch"), true);
  assert.equal(isBaseBranchReviewEvent("workflow_run"), true);
  assert.equal(isBaseBranchReviewEvent("pull_request"), false);
  assert.equal(isBaseBranchReviewEvent(undefined), false);
});
