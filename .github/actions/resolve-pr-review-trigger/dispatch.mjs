// @ts-check
import { hasHoldLabel, isSameRepository, SHA_RE, targetsDefaultBranch } from "./eligibility.mjs";

/** @import { Decision, DispatchInputs, ValidateDispatch } from "./types.ts" */
/** @import { FetchPullRequest, FinalDecision } from "./types.ts" */

const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;

/** @type {ValidateDispatch} */
export function validateDispatchedPullRequest(
  pr,
  { repository, repositoryId, prNumber, inputHeadSha = "" },
) {
  if (!pr || typeof pr !== "object") {
    return { proceed: false, reason: "missing-pull-request" };
  }
  if (pr.state !== "open") {
    return { proceed: false, reason: "pull-request-not-open" };
  }
  if (pr.draft) {
    return { proceed: false, reason: "draft-pr" };
  }
  if (hasHoldLabel(pr.labels)) {
    return { proceed: false, reason: "hold-label-present" };
  }
  if (!isSameRepository(pr, repository, repositoryId)) {
    return { proceed: false, reason: "cross-repository-pr" };
  }
  if (!targetsDefaultBranch(pr)) {
    return { proceed: false, reason: "non-default-base" };
  }
  const headSha = String(pr.head?.sha ?? "");
  if (!SHA_RE.test(headSha)) {
    return { proceed: false, reason: "invalid-head-sha" };
  }
  if (inputHeadSha && headSha !== String(inputHeadSha)) {
    return { proceed: false, reason: "head-sha-mismatch" };
  }
  return {
    proceed: true,
    reason: "dispatch",
    prNumber: String(prNumber),
    headSha,
    prAuthor: String(pr.user?.login ?? ""),
    headRef: String(pr.head?.ref ?? ""),
  };
}

/** @param {DispatchInputs} params @returns {Decision} */
export function evaluateWorkflowDispatch({ ref, verifyProceed, inputPrNumber, inputHeadSha }) {
  if (ref !== "refs/heads/main") {
    return { proceed: false, reason: "non-default-branch-dispatch" };
  }
  if (verifyProceed !== "true") {
    return { proceed: false, reason: "trigger-not-verified" };
  }
  if (!POSITIVE_INT_RE.test(String(inputPrNumber))) {
    return { proceed: false, reason: "invalid-pr-number" };
  }
  if (inputHeadSha && !SHA_RE.test(String(inputHeadSha))) {
    return { proceed: false, reason: "invalid-head-sha" };
  }
  return {
    proceed: true,
    reason: "dispatch",
    prNumber: String(inputPrNumber),
    headSha: String(inputHeadSha),
    needsHeadLookup: !SHA_RE.test(String(inputHeadSha)),
    needsPullRequestCheck: true,
  };
}

/** @type {FetchPullRequest} */
async function fetchPullRequest({ request, repository, prNumber }) {
  try {
    const response = await request(`/repos/${repository}/pulls/${prNumber}`);
    return await response.json();
  } catch (error) {
    throw new Error(
      `Failed to resolve PR #${prNumber}: ${typeof error === "object" && error !== null && "message" in error ? error.message : undefined}`,
      {
        cause: error,
      },
    );
  }
}

/** @type {FinalDecision} */
export async function resolveFinalDecision({ decision, request, env }) {
  if (!decision.needsPullRequestCheck) return decision;
  const pr = await fetchPullRequest({
    request,
    repository: env.GITHUB_REPOSITORY,
    prNumber: decision.prNumber,
  });
  return validateDispatchedPullRequest(pr, {
    repository: env.GITHUB_REPOSITORY || "",
    repositoryId: env.GITHUB_REPOSITORY_ID || "",
    prNumber: decision.prNumber,
    inputHeadSha: decision.headSha,
  });
}
