import { spawnSync } from "node:child_process";

import {
  BASE_BRANCH_REVIEW_EVENTS,
  classifyReviewRunOrigin,
  filterWorkflowRunCandidates,
  isPriorReviewRunCandidate,
  POLICY_DIGEST_MISMATCH,
  RESOLVE_CONTEXT_CHECK_NAME,
  REVIEW_CALLER_FILE,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "#automation-core";
import { GITHUB_MAX_PAGE_SIZE } from "#automation-core/code-hosting";

import { extractReviewStateFromZipBuffer } from "./automation-pr-review-archive.mjs";
import { resolveWorkflowsRepository } from "./automation-pr-review-caller.mjs";
import {
  ensureCommitAndCheckAncestor,
  hasCleanBaseHistory,
  hasReviewWorkflowOfBase,
} from "./review-base-trust.mjs";

const MAX_CANDIDATE_RUNS = 5;
export const SHA_RE = /^[0-9a-f]{40}$/u;

async function readCandidateRun(run, params) {
  const {
    github,
    repo,
    repository,
    prNumber,
    baseRef,
    baseSha,
    mergeBase,
    policyDigest,
    workflowsRepository,
    cwd,
    gitEnv,
    core,
  } = params;
  if (
    !hasReviewWorkflowOfBase({
      cwd,
      gitEnv,
      run,
      mergeBase,
      baseSha,
      baseRef,
      workflowsRepository,
    })
  ) {
    core.info?.(
      `Ignored review run ${run.id}: its commit changes the review caller or local trust paths, the base caller is missing or has a job that is not a trusted reusable-workflow call, the base-branch run commit is not on ${baseRef}, or the caller could not be read`,
    );
    return null;
  }
  const origin = classifyReviewRunOrigin(run, baseRef);
  const needsResolveCheck = origin === "base-branch-trusted" || run.conclusion !== "success";
  const [checksRes, jobsRes, artifactsRes] = await Promise.all([
    github.rest.checks.listForRef({
      ...repo,
      ref: run.head_sha,
      ...(needsResolveCheck ? { check_name: RESOLVE_CONTEXT_CHECK_NAME, filter: "all" } : {}),
      per_page: GITHUB_MAX_PAGE_SIZE,
    }),
    github.rest.actions.listJobsForWorkflowRunAttempt({
      ...repo,
      run_id: run.id,
      attempt_number: run.run_attempt,
      per_page: GITHUB_MAX_PAGE_SIZE,
    }),
    github.rest.actions.listWorkflowRunArtifacts({
      ...repo,
      run_id: run.id,
      per_page: GITHUB_MAX_PAGE_SIZE,
    }),
  ]);
  const verified = verifyPriorReviewRun({
    repository,
    prNumber,
    baseRef,
    workflowsRepository,
    run,
    checkRuns: checksRes?.data?.check_runs || [],
    attemptJobs: jobsRes?.data?.jobs || [],
    artifacts: artifactsRes?.data?.artifacts || [],
  });
  if (!verified.valid || !verified.artifactId) {
    core.info?.(`Ignored review run ${run.id}: ${verified.reason}`);
    return null;
  }

  const dl = await github.rest.actions.downloadArtifact({
    ...repo,
    artifact_id: verified.artifactId,
    archive_format: "zip",
  });
  const parsedState = extractReviewStateFromZipBuffer(Buffer.from(dl.data));
  const checked = validatePriorReviewState({
    state: parsedState,
    repository,
    prNumber,
    expectedRunId: run.id,
    expectedRunAttempt: run.run_attempt,
    expectedHeadSha: verified.reviewedHeadSha,
    baseRef,
    mergeBase,
    currentPolicyDigest: policyDigest,
  });
  if (
    checked.state?.held &&
    !checked.state.released &&
    verified.artifactKind !== "non-pass-state"
  ) {
    return null;
  }
  if (checked.valid) return { state: checked.state, policyChanged: false };
  core.info?.(`Ignored prior review state from run ${run.id}: ${checked.reason}`);
  return { state: null, policyChanged: checked.reason === POLICY_DIGEST_MISMATCH };
}

function listPrCommitShas(cwd, gitEnv, mergeBase, headSha) {
  const shas = new Set();
  if (!SHA_RE.test(mergeBase) || !SHA_RE.test(headSha)) return shas;
  if (!ensureCommitAndCheckAncestor(cwd, gitEnv, mergeBase, headSha)) return shas;
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  const rev = git("rev-list", `${mergeBase}..${headSha}`);
  if (rev.status !== 0) return shas;
  for (const line of String(rev.stdout || "").split(/\r?\n/u)) {
    const sha = line.trim().toLowerCase();
    if (SHA_RE.test(sha)) shas.add(sha);
  }
  shas.add(headSha.toLowerCase());
  return shas;
}

async function listWorkflowScopedRuns({ github, repo, baseRef, event }) {
  if (typeof github?.rest?.actions?.listWorkflowRuns === "function") {
    try {
      return await github.rest.actions.listWorkflowRuns({
        ...repo,
        workflow_id: REVIEW_CALLER_FILE,
        branch: baseRef,
        event,
        status: "completed",
        per_page: GITHUB_MAX_PAGE_SIZE,
      });
    } catch (err) {
      if (Number(err?.status ?? err?.response?.status ?? 0) === 404) {
        return { data: { workflow_runs: [] } };
      }
      throw err;
    }
  }
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo === "function") {
    return await github.rest.actions.listWorkflowRunsForRepo({
      ...repo,
      status: "completed",
      per_page: GITHUB_MAX_PAGE_SIZE,
      branch: baseRef,
      event,
    });
  }
  return null;
}

async function listCandidateRuns({
  github,
  repo,
  repository,
  prNumber,
  headRef,
  baseRef,
  headSha,
  mergeBase,
  cwd,
  gitEnv,
  currentRunId,
  workflowsRepository,
}) {
  const filterByOrigin = (res, expectedOrigin, expectedEvent = "") =>
    (res?.data?.workflow_runs || []).filter(
      (run) =>
        run &&
        Number(run.id) !== currentRunId &&
        classifyReviewRunOrigin(run, baseRef) === expectedOrigin &&
        (expectedOrigin !== "pr-head" || run.head_branch === headRef) &&
        (expectedEvent === "" || run.event === expectedEvent) &&
        isPriorReviewRunCandidate(run, repository, prNumber, baseRef, { workflowsRepository }),
    );

  const [headRes, dispatchRes, workflowRunRes] = await Promise.all([
    typeof github?.rest?.actions?.listWorkflowRunsForRepo === "function"
      ? github.rest.actions.listWorkflowRunsForRepo({
          ...repo,
          status: "completed",
          per_page: GITHUB_MAX_PAGE_SIZE,
          branch: headRef,
        })
      : Promise.resolve(null),
    baseRef && baseRef !== headRef
      ? listWorkflowScopedRuns({ github, repo, baseRef, event: BASE_BRANCH_REVIEW_EVENTS.DISPATCH })
      : Promise.resolve(null),
    baseRef
      ? listWorkflowScopedRuns({
          github,
          repo,
          baseRef,
          event: BASE_BRANCH_REVIEW_EVENTS.WORKFLOW_RUN,
        })
      : Promise.resolve(null),
  ]);

  const headCandidates = filterByOrigin(headRes, "pr-head")
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(0, MAX_CANDIDATE_RUNS);
  const baseBranchRuns = [
    filterByOrigin(
      dispatchRes ?? headRes,
      "base-branch-trusted",
      BASE_BRANCH_REVIEW_EVENTS.DISPATCH,
    ),
    filterByOrigin(workflowRunRes, "base-branch-trusted", BASE_BRANCH_REVIEW_EVENTS.WORKFLOW_RUN),
  ];
  const prCommitShas = baseBranchRuns.some((runs) => runs.length > 0)
    ? listPrCommitShas(cwd, gitEnv, mergeBase, headSha)
    : new Set();
  const baseBranchCandidates = baseBranchRuns.flatMap((runs) =>
    filterWorkflowRunCandidates(runs, prCommitShas, MAX_CANDIDATE_RUNS),
  );

  const byId = new Map();
  for (const run of [...headCandidates, ...baseBranchCandidates]) {
    if (!byId.has(Number(run.id))) byId.set(Number(run.id), run);
  }
  return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
}

async function loadVerifiedPriorState(params) {
  const {
    github,
    repo,
    repository,
    prNumber,
    headRef,
    headSha,
    mergeBase,
    cwd,
    gitEnv,
    currentRunId,
    baseRef,
    workflowsRepository,
    core,
  } = params;
  if (
    typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function" &&
    typeof github?.rest?.actions?.listWorkflowRuns !== "function"
  ) {
    return null;
  }
  const baseCheck = await hasCleanBaseHistory({
    github,
    repo,
    prNumber,
    headRef,
    baseRef,
    core,
  });
  if (!baseCheck.ok || !baseCheck.headRef) return null;

  const candidates = await listCandidateRuns({
    github,
    repo,
    repository,
    prNumber,
    headRef: baseCheck.headRef,
    baseRef,
    headSha,
    mergeBase,
    cwd,
    gitEnv,
    currentRunId,
    workflowsRepository,
  });

  for (const run of candidates) {
    const candidate = await readCandidateRun(run, params);
    if (candidate?.state) return candidate.state;
    if (candidate?.policyChanged) return null;
  }
  return null;
}

function isPermissionDeniedError(err) {
  const status = Number(err?.status ?? err?.response?.status ?? 0);
  if (status === 403) return true;
  const msg = String(err?.message || "");
  return /resource not accessible by integration|forbidden|\b403\b/iu.test(msg);
}

async function tryLoadPriorState(params) {
  try {
    return await loadVerifiedPriorState(params);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      params.core.warning?.(
        `Incremental PR review requires actions: read and checks: read on github.token (HTTP 403: ${err.message}); falling back fail-closed to full review. Ensure the caller workflow and review-pull-request.yml grant actions: read and checks: read before enabling incremental review.`,
      );
      return null;
    }
    params.core.info?.(
      `Could not load prior review state; falling back to full review: ${err.message}`,
    );
    return null;
  }
}

export async function loadStateOfAncestorReview(params) {
  const { github, context, core, env, inputs, cwd, gitEnv } = params;
  const state = await tryLoadPriorState({
    github,
    repo: context.repo,
    repository: inputs.repository,
    prNumber: inputs.prNumber,
    headRef: String(env.GITHUB_HEAD_REF || "").trim(),
    headSha: inputs.headSha,
    currentRunId: Number(env.GITHUB_RUN_ID || "0"),
    baseRef: inputs.baseRef,
    baseSha: inputs.baseSha,
    mergeBase: inputs.mergeBase,
    policyDigest: inputs.policyDigest,
    workflowsRepository: resolveWorkflowsRepository(env),
    cwd,
    gitEnv,
    core,
  });
  if (state === null || ensureCommitAndCheckAncestor(cwd, gitEnv, state.head_sha, inputs.headSha)) {
    return state;
  }
  core.info?.("The earlier reviewed commit is not an ancestor of this head; running a full review");
  return null;
}
