import { spawnSync } from "node:child_process";
import path from "node:path";

import {
  BASE_BRANCH_REVIEW_EVENTS,
  classifyReviewRunOrigin,
  filterWorkflowRunCandidates,
  isBaseBranchReviewEvent,
  isPriorReviewRunCandidate,
  needsResolveContextCheck,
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
import { readJsonObject } from "./stage-policy-input.mjs";

const MAX_CANDIDATE_RUNS = 5;
const MAX_READ_AHEAD_RUNS = 3;
export const SHA_RE = /^[0-9a-f]{40}$/u;

function startRead(read) {
  const answer = (async () => read())();
  answer.catch(() => {});
  return answer;
}

function createEvidenceReader({ github, repo }, candidates) {
  const lists = new Map();
  const startList = (run) => {
    if (!lists.has(run.id)) {
      const query = { ...repo, run_id: run.id, per_page: GITHUB_MAX_PAGE_SIZE };
      lists.set(
        run.id,
        startRead(() => github.rest.actions.listWorkflowRunArtifacts(query)),
      );
    }
    return lists.get(run.id);
  };
  const startChecks = (run, needsResolveCheck) =>
    startRead(() =>
      github.rest.checks.listForRef({
        ...repo,
        ref: run.head_sha,
        ...(needsResolveCheck ? { check_name: RESOLVE_CONTEXT_CHECK_NAME, filter: "all" } : {}),
        per_page: GITHUB_MAX_PAGE_SIZE,
      }),
    );
  const startJobs = (run) =>
    startRead(() =>
      github.rest.actions.listJobsForWorkflowRunAttempt({
        ...repo,
        run_id: run.id,
        attempt_number: run.run_attempt,
        per_page: GITHUB_MAX_PAGE_SIZE,
      }),
    );

  return async (run, params) => {
    const isFirst = lists.size === 0;
    const needsResolveCheck = (artifacts) =>
      needsResolveContextCheck({ ...params, run, artifacts });
    const list = startList(run);
    const expected = needsResolveCheck([]);
    const early = isFirst ? { checks: startChecks(run, expected), jobs: startJobs(run) } : null;

    const artifacts = (await list)?.data?.artifacts || [];
    const needed = needsResolveCheck(artifacts);
    const isExpected = early !== null && needed === expected;
    if (isExpected) {
      candidates.slice(candidates.indexOf(run) + 1, MAX_READ_AHEAD_RUNS).forEach(startList);
    }
    const [checksRes, jobsRes] = await Promise.all([
      isExpected ? early.checks : startChecks(run, needed),
      early?.jobs ?? startJobs(run),
    ]);
    return {
      artifacts,
      checkRuns: checksRes?.data?.check_runs || [],
      attemptJobs: jobsRes?.data?.jobs || [],
    };
  };
}

async function readCandidateRun(run, params, readEvidence) {
  const { github, repo, baseRef, core } = params;
  if (!hasReviewWorkflowOfBase({ ...params, run })) {
    core.info?.(
      `Ignored review run ${run.id}: its commit changes the review caller or local trust paths, the base caller is missing or has a job that is not a trusted reusable-workflow call, the base-branch run commit is not on ${baseRef}, or the caller could not be read`,
    );
    return null;
  }
  const verified = verifyPriorReviewRun({ ...params, run, ...(await readEvidence(run, params)) });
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
  const nonPass = verified.artifactKind === "non-pass-state";
  if (parsedState?.held && !parsedState.released && !nonPass) return null;
  const checked = validatePriorReviewState({
    ...params,
    state: parsedState,
    expectedRunId: run.id,
    expectedRunAttempt: run.run_attempt,
    expectedHeadSha: verified.reviewedHeadSha,
    releaseHeadSha: nonPass ? params.headSha : undefined,
    currentPolicyDigest: params.policyDigest,
  });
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

async function listCompletedRuns({ github, repo }, branch, event) {
  const actions = github.rest.actions;
  const query = { ...repo, branch, status: "completed", per_page: GITHUB_MAX_PAGE_SIZE };
  if (!event) return actions.listWorkflowRunsForRepo?.(query);
  if (!actions.listWorkflowRuns) return actions.listWorkflowRunsForRepo({ ...query, event });
  try {
    return await actions.listWorkflowRuns({ ...query, event, workflow_id: REVIEW_CALLER_FILE });
  } catch (err) {
    if (Number(err?.status ?? err?.response?.status) === 404) return null;
    throw err;
  }
}

async function listCandidateRuns(params) {
  const { repository, prNumber, headRef, baseRef, currentRunId, workflowsRepository } = params;
  const { DISPATCH, WORKFLOW_RUN } = BASE_BRANCH_REVIEW_EVENTS;
  const filterByOrigin = (res, origin, event) =>
    (res?.data?.workflow_runs || []).filter(
      (run) =>
        run &&
        Number(run.id) !== currentRunId &&
        classifyReviewRunOrigin(run, baseRef) === origin &&
        (event ? run.event === event : run.head_branch === headRef) &&
        isPriorReviewRunCandidate(run, repository, prNumber, baseRef, { workflowsRepository }),
    );

  const [headRes, dispatchRes, workflowRunRes] = await Promise.all([
    listCompletedRuns(params, headRef),
    baseRef === headRef ? null : listCompletedRuns(params, baseRef, DISPATCH),
    listCompletedRuns(params, baseRef, WORKFLOW_RUN),
  ]);
  const headCandidates = filterByOrigin(headRes, "pr-head")
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(0, MAX_CANDIDATE_RUNS);
  const baseBranchRuns = [
    filterByOrigin(baseRef === headRef ? headRes : dispatchRes, "base-branch-trusted", DISPATCH),
    filterByOrigin(workflowRunRes, "base-branch-trusted", WORKFLOW_RUN),
  ];
  const prCommitShas = baseBranchRuns.some((runs) => runs.length > 0)
    ? listPrCommitShas(params.cwd, params.gitEnv, params.mergeBase, params.headSha)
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

async function loadVerifiedPriorState(params, baseCheck) {
  const { github } = params;
  if (
    typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function" &&
    typeof github?.rest?.actions?.listWorkflowRuns !== "function"
  ) {
    return null;
  }
  const candidates = await listCandidateRuns({ ...params, headRef: baseCheck.headRef });
  const readEvidence = createEvidenceReader(params, candidates);
  for (const run of candidates) {
    const baseRun = run.event === BASE_BRANCH_REVIEW_EVENTS.WORKFLOW_RUN;
    const baseSha = baseRun && baseCheck.tip ? baseCheck.tip : params.baseSha;
    const trust = { baseSha, baseTag: baseCheck.baseTag };
    const candidate = await readCandidateRun(run, { ...params, ...trust }, readEvidence);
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
  let releasable = false;
  let state = null;
  try {
    const baseCheck = await hasCleanBaseHistory(params);
    if (baseCheck.ok) {
      const run = { event: params.eventName, head_sha: params.headSha };
      releasable =
        isBaseBranchReviewEvent(run.event) || hasReviewWorkflowOfBase({ ...params, run });
      state = await loadVerifiedPriorState(params, baseCheck);
    }
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      releasable = false;
      params.core.warning?.(
        `Incremental PR review requires actions: read and checks: read on github.token (HTTP 403: ${err.message}); falling back fail-closed to full review. Ensure the caller workflow and review-pull-request.yml grant actions: read and checks: read before enabling incremental review.`,
      );
    } else {
      params.core.info?.(
        `Could not load prior review state; falling back to full review: ${err.message}`,
      );
    }
  }
  return { state, releasable };
}

function readStagedHeadRef(env) {
  if (!env.RUNNER_TEMP) return "";
  const meta = readJsonObject(path.join(env.RUNNER_TEMP, "pr-meta.json"));
  return typeof meta?.headRef === "string" ? meta.headRef : "";
}

export async function loadStateOfAncestorReview(params) {
  const { github, context, core, env, inputs, cwd, gitEnv } = params;
  const { state, releasable } = await tryLoadPriorState({
    ...inputs,
    github,
    repo: context.repo,
    headRef: String(env.GITHUB_HEAD_REF || "").trim(),
    stagedHeadRef: readStagedHeadRef(env),
    currentRunId: Number(env.GITHUB_RUN_ID || "0"),
    workflowsRepository: resolveWorkflowsRepository(env),
    cwd,
    gitEnv,
    core,
  });
  if (
    state === null ||
    state.head_sha === inputs.headSha ||
    ensureCommitAndCheckAncestor(cwd, gitEnv, state.head_sha, inputs.headSha)
  ) {
    return { state, releasable };
  }
  core.info?.("The earlier reviewed commit is not an ancestor of this head; running a full review");
  return { state: null, releasable };
}
