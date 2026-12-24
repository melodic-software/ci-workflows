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
const { readAiVerdicts } = require("../automerge-dependabot/gate.cjs");

const stop = (reason) => ({ proceed: false, reason });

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

export async function resolveWorkflowRunReview({
  request,
  repository,
  repositoryId,
  payload = {},
  trustedIds = new Set(),
}) {
  const workflowRun = payload.workflow_run;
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

  let reviewStandardsSync = false;
  if (
    isStandardsSyncBotPr({
      senderLogin: checked.senderLogin,
      authorLogin: checked.authorLogin,
      headRef: checked.headRef,
    })
  ) {
    const needsReview = await standardsSyncNeedsReview({
      request,
      repository,
      pullRequest: pr,
    });
    if (!needsReview) {
      return stop(STANDARDS_SYNC_STOP);
    }
    reviewStandardsSync = true;
  }

  const comments = await readAll(request, `/repos/${repository}/issues/${pr.number}/comments`);
  if (readAiVerdicts(comments, checked.headSha).length > 0) {
    return stop("already-reviewed");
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
