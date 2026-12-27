import { createRequire } from "node:module";

import {
  findUntrusted,
  hasHoldLabel,
  isReleaseBotPr,
  isSameRepository,
  isStandardsSyncBotPr,
  readAll,
  SHA_RE,
  STANDARDS_SYNC_STOP,
  targetsDefaultBranch,
} from "./eligibility.mjs";
import { standardsSyncNeedsReview } from "./standards-sync-review.mjs";

const require = createRequire(import.meta.url);
const {
  PRE_AI_PROVENANCES,
  REVIEW_WORKFLOW_FILE,
  readAiVerdicts,
} = require("../automerge-dependabot/gate.cjs");

const REVIEW_JOB_PREFIX = "Review Pull Request / ";
const PR_CHECKS_WORKFLOW_FILE = "pr-require-checks.yml";
const TRIGGER_ONLY_JOB = /^Review Pull Request \/ Resolve PR Context(?: \/ .*)?$/u;
const VERDICT_JOB_NAME = "Review Pull Request / Publish Pipeline Verdict";
const LANES_VERDICT_AUTHOR = "melodic-automation-lanes[bot]";

const stop = (reason) => ({ proceed: false, reason });
export const ALREADY_REVIEWED = Object.freeze(stop("already-reviewed"));

function isSameWorkflowRunRepository(workflowRun, repository, repositoryId) {
  if (workflowRun?.head_repository?.full_name !== repository) return false;
  if (repositoryId && workflowRun?.head_repository?.id != null) {
    return String(workflowRun.head_repository.id) === String(repositoryId);
  }
  return true;
}

async function findPullRequest({ request, repository, workflowRun, payload }) {
  const [owner] = repository.split("/");
  const head = encodeURIComponent(`${owner}:${workflowRun.head_branch}`);
  const response = await request(`/repos/${repository}/pulls?state=open&head=${head}`);
  const pulls = await response.json();
  if (!Array.isArray(pulls)) return undefined;
  return pulls.find(
    (pr) => pr.head?.sha === workflowRun.head_sha && targetsDefaultBranch(pr, payload),
  );
}

async function fetchFullPullRequest({ request, repository, prNumber }) {
  const response = await request(`/repos/${repository}/pulls/${prNumber}`);
  return await response.json();
}

function validatePullRequest({ pr, workflowRun, repository, repositoryId, payload, trustedIds }) {
  if (!isSameRepository(pr, repository, repositoryId)) {
    return stop("cross-repository-pr");
  }
  if (pr.draft) {
    return stop("draft-pr");
  }
  if (hasHoldLabel(pr.labels)) {
    return stop("hold-label-present");
  }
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
    return {
      proceed: false,
      reason: `untrusted-${untrusted.role}`,
      accountId: untrusted.id,
    };
  }
  return {
    proceed: true,
    headSha,
    senderLogin,
    authorLogin,
    headRef,
  };
}

function isDegradedVerdict(meta) {
  return (
    PRE_AI_PROVENANCES.has(meta?.code_provenance ?? "none") ||
    PRE_AI_PROVENANCES.has(meta?.security_provenance ?? "none")
  );
}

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

function isCandidateReviewRun({ run, headSha, runId, allowFailedVerdict }) {
  const isEarlier = !Number.isFinite(runId) || runId <= 0 || run.id < runId;
  if (!isEarlier) return false;
  const matchesHead = run.head_sha === headSha || String(run.display_title ?? "").includes(headSha);
  if (!matchesHead) return false;
  if (run.status !== "completed" || run.conclusion === "success") return true;
  return allowFailedVerdict && run.conclusion === "failure";
}

function isReviewJob(job) {
  return String(job?.name ?? "").startsWith(REVIEW_JOB_PREFIX);
}

function isDownstreamReviewJob(job) {
  const name = String(job?.name ?? "");
  return name.startsWith(REVIEW_JOB_PREFIX) && !TRIGGER_ONLY_JOB.test(name);
}

function inProgressRunConfirmsReview(jobs) {
  const contextCompleted = jobs.some(
    (job) => TRIGGER_ONLY_JOB.test(String(job?.name ?? "")) && job?.conclusion === "success",
  );
  const downstreamSkipped = jobs.some(
    (job) => isDownstreamReviewJob(job) && job?.conclusion === "skipped",
  );
  if (contextCompleted && downstreamSkipped) {
    return jobs.some((job) => isDownstreamReviewJob(job) && job?.conclusion !== "skipped");
  }
  return jobs.some((job) => isReviewJob(job) && job?.conclusion !== "skipped");
}

async function runConfirmsReview({ request, repository, run, allowFailedVerdict }) {
  const response = await request(
    `/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100`,
  );
  const { jobs } = await response.json();
  if (!Array.isArray(jobs)) return false;
  if (run.status !== "completed") {
    return inProgressRunConfirmsReview(jobs);
  }
  return jobs.some(
    (job) =>
      job?.name === VERDICT_JOB_NAME &&
      (job.conclusion === "success" || (allowFailedVerdict && job.conclusion === "failure")),
  );
}

async function hasConfirmedReviewRun({ request, repository, headSha, runId, allowFailedVerdict }) {
  const response = await request(
    `/repos/${repository}/actions/workflows/${REVIEW_WORKFLOW_FILE}/runs?per_page=100`,
  );
  const { workflow_runs: runs } = await response.json();
  if (!Array.isArray(runs)) return false;
  const candidates = runs.filter((run) =>
    isCandidateReviewRun({ run, headSha, runId, allowFailedVerdict }),
  );
  for (const run of candidates) {
    if (await runConfirmsReview({ request, repository, run, allowFailedVerdict })) return true;
  }
  return false;
}

export async function hasPassedChecksRun({ request, repository, headSha }) {
  const response = await request(
    `/repos/${repository}/actions/workflows/${PR_CHECKS_WORKFLOW_FILE}/runs?event=pull_request&head_sha=${encodeURIComponent(headSha)}&status=completed&per_page=100`,
  );
  const { workflow_runs: runs } = await response.json();
  if (!Array.isArray(runs)) return false;
  return runs.some((run) => run?.head_sha === headSha && run?.conclusion === "success");
}

export async function isAlreadyReviewed({ request, repository, prNumber, headSha, runId }) {
  const comments = await readAll(request, `/repos/${repository}/issues/${prNumber}/comments`);
  const summary = summarizeVerdictComments(comments, headSha);
  if (summary.hasRealLanesVerdict) return true;
  if (summary.hasOnlyDegradedVerdict) return false;
  return hasConfirmedReviewRun({
    request,
    repository,
    headSha,
    runId,
    allowFailedVerdict: summary.hasRealActionsVerdict,
  });
}

function validateWorkflowRunEnvelope({ workflowRun, repository, repositoryId }) {
  if (workflowRun?.event !== "pull_request") {
    return stop("non-pull-request-workflow-run");
  }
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

export async function resolveWorkflowRunReview({
  request,
  repository,
  repositoryId,
  payload = {},
  trustedIds = new Set(),
  runId,
}) {
  const workflowRun = payload.workflow_run;
  const envelopeFailure = validateWorkflowRunEnvelope({
    workflowRun,
    repository,
    repositoryId,
  });
  if (envelopeFailure) return envelopeFailure;

  const pr = await findPullRequest({
    request,
    repository,
    workflowRun,
    payload,
  });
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

  let reviewStandardsSync = false;
  if (
    isStandardsSyncBotPr({
      senderLogin: checked.senderLogin,
      authorLogin: checked.authorLogin,
      headRef: checked.headRef,
    })
  ) {
    const fullPr = await fetchFullPullRequest({
      request,
      repository,
      prNumber: pr.number,
    });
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

  if (
    await isAlreadyReviewed({
      request,
      repository,
      prNumber: pr.number,
      headSha: checked.headSha,
      runId,
    })
  ) {
    return ALREADY_REVIEWED;
  }

  return {
    proceed: true,
    reason: reviewStandardsSync ? "standards-sync-needs-review" : "workflow-run-checks-passed",
    prNumber: String(pr.number),
    headSha: checked.headSha,
    prAuthor: checked.authorLogin,
    headRef: checked.headRef,
  };
}
