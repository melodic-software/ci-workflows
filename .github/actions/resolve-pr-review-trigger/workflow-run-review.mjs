// @ts-check
import { createRequire } from "node:module";

import {
  isPostContextReviewJob,
  isReviewContextJob,
  REVIEW_CALLER_PATH,
  REVIEW_JOB_PREFIX,
  REVIEW_VERDICT_JOB_NAME,
} from "#automation-core/code-hosting";

import { matchesReferencedWorkflow, SHARED_REVIEW } from "../_review-verdict/pass-file.mjs";
import {
  findUntrusted,
  isReleaseBotPr,
  isSameRepository,
  isStandardsSyncBotPr,
  readAll,
  SHA_RE,
  STANDARDS_SYNC_STOP,
  stopIfHeld,
  targetsDefaultBranch,
} from "./eligibility.mjs";
import { changesReviewCaller, isHoldReleased } from "./released-hold.mjs";
import { standardsSyncNeedsReview } from "./standards-sync-review.mjs";

/** @import { Reader, RunReader, HeadRequest, ReleaseRequest, WorkflowRequest, Decision, Stop, BotBranch, Candidate, SyncRequest } from "./types.ts" */
/** @import { WorkflowRun, Job, Jobs, Runs, TriggerPull } from "../check-trusted-trigger/types.ts" */
/** @import { PullComment } from "../automerge-dependabot/types.ts" */

const require = createRequire(import.meta.url);
const {
  PRE_AI_PROVENANCES,
  REVIEW_WORKFLOW_FILE,
  readAiVerdicts,
} = require("../automerge-dependabot/gate.cjs");

const PR_CHECKS_WORKFLOW_FILE = "pr-require-checks.yml";
const LANES_VERDICT_AUTHOR = "melodic-automation-lanes[bot]";

/** @param {string} reason @returns {Stop} */
const stop = (reason) => ({ proceed: false, reason });
export const ALREADY_REVIEWED = Object.freeze(stop("already-reviewed"));

/** @param {WorkflowRun} workflowRun @param {string} repository @param {string} repositoryId */
function isSameWorkflowRunRepository(workflowRun, repository, repositoryId) {
  if (workflowRun?.head_repository?.full_name !== repository) return false;
  if (repositoryId && workflowRun?.head_repository?.id != null) {
    return String(workflowRun.head_repository.id) === String(repositoryId);
  }
  return true;
}

/** @param {RunReader & Pick<WorkflowRequest, "payload">} params */
async function findPullRequest({ request, repository, workflowRun, payload }) {
  const [owner] = repository.split("/");
  const head = encodeURIComponent(`${owner}:${workflowRun.head_branch}`);
  const response = await request(`/repos/${repository}/pulls?state=open&head=${head}`);
  /** @type {TriggerPull[]} */
  const pulls = await response.json();
  if (!Array.isArray(pulls)) return undefined;
  return pulls.find(
    (pr) => pr.head?.sha === workflowRun.head_sha && targetsDefaultBranch(pr, payload),
  );
}

/** @param {Reader & { prNumber: number }} params @returns {Promise<SyncRequest["pullRequest"]>} */
async function fetchFullPullRequest({ request, repository, prNumber }) {
  const response = await request(`/repos/${repository}/pulls/${prNumber}`);
  return await response.json();
}

/**
 * @param {Omit<WorkflowRequest, "request" | "runId" | "trustedPeople"> & { pr: TriggerPull, workflowRun: WorkflowRun }} params
 * @returns {Stop | (BotBranch & { proceed: true, headSha: string})}
 */
function validatePullRequest({ pr, workflowRun, repository, repositoryId, payload, trustedIds }) {
  if (!isSameRepository(pr, repository, repositoryId)) {
    return stop("cross-repository-pr");
  }
  if (pr.draft) {
    return stop("draft-pr");
  }
  const held = stopIfHeld(pr);
  if (held) return held;
  if (!targetsDefaultBranch(pr, payload)) {
    return stop("non-default-base");
  }
  const headSha = String(pr.head?.sha ?? "");
  if (!SHA_RE.test(headSha)) {
    return stop("invalid-head-sha");
  }
  const senderLogin = workflowRun.actor?.login ?? "";
  const authorLogin = pr.user?.login ?? "";
  const headRef = pr.head?.ref ?? "";
  if (isReleaseBotPr({ senderLogin, authorLogin, headRef })) {
    return stop("release-bot-pr");
  }
  const untrusted = findUntrusted(pr, workflowRun.actor, trustedIds);
  if (untrusted) {
    return { proceed: false, reason: `untrusted-${untrusted.role}`, accountId: untrusted.id };
  }
  return { proceed: true, headSha, senderLogin, authorLogin, headRef };
}

/** @param {ReturnType<typeof readAiVerdicts>[number]} meta */
function isDegradedVerdict(meta) {
  return (
    meta?.outcome === "waiting" ||
    PRE_AI_PROVENANCES.has(meta?.code_provenance ?? "none") ||
    PRE_AI_PROVENANCES.has(meta?.security_provenance ?? "none")
  );
}

/** @param {PullComment[]} comments @param {string} headSha */
function summarizeVerdictComments(comments, headSha) {
  let hasRealLanesVerdict = false;
  let hasRealActionsVerdict = false;
  let hasDegradedVerdict = false;
  for (const comment of comments) {
    for (const meta of readAiVerdicts([comment], headSha)) {
      if (isDegradedVerdict(meta)) {
        hasDegradedVerdict = true;
      } else if (comment?.user?.login === LANES_VERDICT_AUTHOR) {
        hasRealLanesVerdict = true;
      } else {
        hasRealActionsVerdict = true;
      }
    }
  }
  return {
    hasRealLanesVerdict,
    hasRealActionsVerdict,
    hasOnlyDegradedVerdict: hasDegradedVerdict && !hasRealLanesVerdict && !hasRealActionsVerdict,
  };
}

/** @param {Candidate & { run: WorkflowRun }} params */
function isCandidateReviewRun({ run, headSha, runId, allowFailedVerdict }) {
  const isEarlier = !Number.isFinite(runId) || runId <= 0 || run.id < runId;
  if (!isEarlier) return false;
  const matchesHead = run.head_sha === headSha || String(run.display_title ?? "").includes(headSha);
  if (!matchesHead || !matchesReferencedWorkflow(run, SHARED_REVIEW)) return false;
  if (run.status !== "completed" || run.conclusion === "success") return true;
  return allowFailedVerdict && run.conclusion === "failure";
}

/** @param {Job} job */
function isReviewJob(job) {
  return String(job?.name ?? "").startsWith(REVIEW_JOB_PREFIX);
}

/** @param {Job} job */
function isDownstreamReviewJob(job) {
  return isPostContextReviewJob(String(job?.name ?? ""));
}

/** @param {Job[]} jobs */
function inProgressRunConfirmsReview(jobs) {
  const contextCompleted = jobs.some(
    (job) => isReviewContextJob(String(job?.name ?? "")) && job?.conclusion === "success",
  );
  const downstreamSkipped = jobs.some(
    (job) => isDownstreamReviewJob(job) && job?.conclusion === "skipped",
  );
  if (contextCompleted && downstreamSkipped) {
    return jobs.some((job) => isDownstreamReviewJob(job) && job?.conclusion !== "skipped");
  }
  return jobs.some((job) => isReviewJob(job) && job?.conclusion !== "skipped");
}

/** @param {Reader & { run: WorkflowRun, allowFailedVerdict: boolean }} params */
async function runConfirmsReview({ request, repository, run, allowFailedVerdict }) {
  const response = await request(
    `/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100`,
  );
  /** @type {Jobs} */
  const { jobs } = await response.json();
  if (!Array.isArray(jobs)) return false;
  if (run.status !== "completed") {
    return inProgressRunConfirmsReview(jobs);
  }
  return jobs.some(
    (job) =>
      job?.name === REVIEW_VERDICT_JOB_NAME &&
      (job.conclusion === "success" || (allowFailedVerdict && job.conclusion === "failure")),
  );
}

/** @param {Reader} params */
async function listReviewRuns({ request, repository }) {
  const response = await request(
    `/repos/${repository}/actions/workflows/${REVIEW_WORKFLOW_FILE}/runs?per_page=100`,
  );
  /** @type {Runs} */
  const { workflow_runs: runs } = await response.json();
  return runs;
}

/** @param {Reader & Candidate & { runs: WorkflowRun[] | undefined }} params */
async function hasConfirmedReviewRun({ request, repository, runs, ...candidate }) {
  if (!Array.isArray(runs)) return false;
  const { allowFailedVerdict } = candidate;
  const candidates = runs.filter((run) => isCandidateReviewRun({ run, ...candidate }));
  for (const run of candidates) {
    if (await runConfirmsReview({ request, repository, run, allowFailedVerdict })) return true;
  }
  return false;
}

/** @param {HeadRequest} params */
export async function hasPassedChecksRun({ request, repository, headSha }) {
  const response = await request(
    `/repos/${repository}/actions/workflows/${PR_CHECKS_WORKFLOW_FILE}/runs?event=pull_request&head_sha=${encodeURIComponent(headSha)}&status=completed&per_page=100`,
  );
  /** @type {Runs} */
  const { workflow_runs: runs } = await response.json();
  if (!Array.isArray(runs)) return false;
  return runs.some((run) => run?.head_sha === headSha && run?.conclusion === "success");
}

/** @template T @param {Promise<T>} promise */
function failOnlyWhenAwaited(promise) {
  promise.catch(() => {});
  return promise;
}

/** @param {HeadRequest & { prNumber: number | string, runId: number }} params */
export async function isAlreadyReviewed({ request, repository, prNumber, headSha, runId }) {
  /** @type {Promise<PullComment[]>} */
  const commentsRead = readAll(request, `/repos/${repository}/issues/${prNumber}/comments`);
  const runsRead = failOnlyWhenAwaited(listReviewRuns({ request, repository }));
  const comments = await commentsRead;
  const summary = summarizeVerdictComments(comments, headSha);
  if (summary.hasRealLanesVerdict) return true;
  if (summary.hasOnlyDegradedVerdict) return false;
  return hasConfirmedReviewRun({
    request,
    repository,
    runs: await runsRead,
    headSha,
    runId,
    allowFailedVerdict: summary.hasRealActionsVerdict,
  });
}

/** @param {Pick<WorkflowRequest, "repository" | "repositoryId"> & { workflowRun: WorkflowRun }} params */
function validateWorkflowRunEnvelope({ workflowRun, repository, repositoryId }) {
  if (workflowRun.status !== "completed" || workflowRun.conclusion !== "success") {
    return stop("checks-not-successful");
  }
  if (!isSameWorkflowRunRepository(workflowRun, repository, repositoryId)) {
    return stop("cross-repository-pr");
  }
  if (!SHA_RE.test(String(workflowRun.head_sha ?? ""))) {
    return stop("invalid-head-sha");
  }
  if (!workflowRun.head_branch) {
    return stop("no-matching-pull-request");
  }
  return null;
}

/** @param {ReleaseRequest} params @returns {Promise<Stop | null>} */
async function stopUnlessReleased(params) {
  if (!(await changesReviewCaller(params))) return stop("review-caller-unchanged");
  if (!(await isHoldReleased(params))) return stop("hold-not-released");
  return (await hasPassedChecksRun(params)) ? null : stop("checks-not-successful");
}

/** @param {WorkflowRequest} params @returns {Promise<Decision>} */
export async function resolveWorkflowRunReview({
  request,
  repository,
  repositoryId,
  payload = {},
  trustedIds = new Set(),
  trustedPeople = new Set(),
  runId,
}) {
  const workflowRun = payload.workflow_run;
  if (workflowRun?.event !== "pull_request") {
    return stop("non-pull-request-workflow-run");
  }
  const envelopeFailure = validateWorkflowRunEnvelope({ workflowRun, repository, repositoryId });
  if (envelopeFailure) return envelopeFailure;

  const pr = await findPullRequest({ request, repository, workflowRun, payload });
  if (!pr) {
    return stop("no-matching-pull-request");
  }

  const checked = validatePullRequest({
    pr,
    workflowRun,
    repository,
    repositoryId,
    payload,
    trustedIds,
  });
  if (!checked.proceed) {
    return checked;
  }

  const { headSha } = checked;
  if (workflowRun.path === REVIEW_CALLER_PATH) {
    const prNumber = pr.number;
    const stopped = await stopUnlessReleased({
      request,
      repository,
      prNumber,
      headSha,
      trustedPeople,
    });
    return (
      stopped ?? {
        proceed: true,
        reason: "hold-released",
        prNumber: String(prNumber),
        headSha,
        prAuthor: checked.authorLogin,
        headRef: checked.headRef,
      }
    );
  }

  let reviewStandardsSync = false;
  if (
    isStandardsSyncBotPr({
      senderLogin: checked.senderLogin,
      authorLogin: checked.authorLogin,
      headRef: checked.headRef,
    })
  ) {
    const fullPr = await fetchFullPullRequest({ request, repository, prNumber: pr.number });
    const needsReview = await standardsSyncNeedsReview({
      request,
      repository,
      pullRequest: fullPr,
    });
    if (!needsReview) {
      return stop(STANDARDS_SYNC_STOP);
    }
    reviewStandardsSync = true;
  }

  if (await isAlreadyReviewed({ request, repository, prNumber: pr.number, headSha, runId })) {
    return ALREADY_REVIEWED;
  }

  return {
    proceed: true,
    reason: reviewStandardsSync ? "standards-sync-needs-review" : "workflow-run-checks-passed",
    prNumber: String(pr.number),
    headSha,
    prAuthor: checked.authorLogin,
    headRef: checked.headRef,
  };
}
