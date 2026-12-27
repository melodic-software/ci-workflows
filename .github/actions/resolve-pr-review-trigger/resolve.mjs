#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { DEPENDABOT_USER_ID, DEPENDABOT_USER_LOGIN } from "#automation-core/code-hosting";
import { writeGithubOutputs } from "#automation-core/runtime";

import { loadTrustedList, trustedListPath } from "../check-trusted-trigger/trusted-actors.mjs";
import { resolveDependabotReview } from "./dependabot-review.mjs";
import {
  findUntrusted,
  hasHoldLabel,
  isHoldRelease,
  isReleaseBotPr,
  isSameRepository,
  isStandardsSyncBotPr,
  SHA_RE,
  STANDARDS_SYNC_STOP,
  targetsDefaultBranch,
} from "./eligibility.mjs";
import { hasPassedReview } from "./passed-review.mjs";
import { standardsSyncNeedsReview } from "./standards-sync-review.mjs";
import {
  ALREADY_REVIEWED,
  hasPassedChecksRun,
  isAlreadyReviewed,
  resolveWorkflowRunReview,
} from "./workflow-run-review.mjs";

const STANDARDS_POLICY_PATH = "components/dependabot-policy/policy.json";
const lacksActionsRead = ({ allowWorkflowRun: isAllowed = true }) => !isAllowed;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;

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

function evaluateWorkflowDispatch({ ref, verifyProceed, inputPrNumber, inputHeadSha }) {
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

function checkPullRequestPayload({ pr, payload, repository, repositoryId }) {
  if (!pr) {
    return { proceed: false, reason: "missing-pull-request" };
  }
  if (!isSameRepository(pr, repository, repositoryId)) {
    return { proceed: false, reason: "cross-repository-pr" };
  }
  if (pr.draft) {
    return { proceed: false, reason: "draft-pr" };
  }
  if (payload.action === "edited" && !payload.changes?.base) {
    return { proceed: false, reason: "non-base-edit" };
  }
  if (payload.action === "unlabeled" && !isHoldRelease(payload)) {
    return { proceed: false, reason: "unrelated-unlabel" };
  }
  if (hasHoldLabel(pr.labels)) {
    return { proceed: false, reason: "hold-label-present" };
  }
  return null;
}

function checkDependabotRouting({ eventName, sender, author }) {
  const isDependabotSender = (sender?.login ?? "") === DEPENDABOT_USER_LOGIN;
  const isDependabotAuthor = (author?.login ?? "") === DEPENDABOT_USER_LOGIN;
  const hasTrustedDependabotIds =
    sender?.id === DEPENDABOT_USER_ID && author?.id === DEPENDABOT_USER_ID;
  if (eventName === "pull_request" && isDependabotSender) {
    return { proceed: false, reason: "dependabot-uses-pull-request-target" };
  }
  if (
    eventName === "pull_request_target" &&
    (!isDependabotSender || !isDependabotAuthor || !hasTrustedDependabotIds)
  ) {
    return { proceed: false, reason: "pull-request-target-dependabot-only" };
  }
  return null;
}

function checkBotExclusions({ senderLogin, authorLogin, headRef, reviewStandardsSync }) {
  if (isReleaseBotPr({ senderLogin, authorLogin, headRef })) {
    return { proceed: false, reason: "release-bot-pr" };
  }
  if (!reviewStandardsSync && isStandardsSyncBotPr({ senderLogin, authorLogin, headRef })) {
    return { proceed: false, reason: STANDARDS_SYNC_STOP };
  }
  return null;
}

export function evaluateReviewTrigger(options) {
  const {
    eventName,
    ref,
    repository,
    repositoryId,
    verifyProceed,
    inputPrNumber = "",
    inputHeadSha = "",
    payload = {},
    reviewStandardsSync = false,
    trustedIds = new Set(),
  } = options;

  if (eventName === "workflow_dispatch") {
    return evaluateWorkflowDispatch({
      ref,
      verifyProceed,
      inputPrNumber,
      inputHeadSha,
    });
  }
  if (eventName !== "pull_request" && eventName !== "pull_request_target") {
    return { proceed: false, reason: "unsupported-event" };
  }

  const pr = payload.pull_request;
  const payloadFailure = checkPullRequestPayload({
    pr,
    payload,
    repository,
    repositoryId,
  });
  if (payloadFailure) return payloadFailure;

  const senderLogin = payload.sender?.login ?? "";
  const authorLogin = pr.user?.login ?? "";
  const headRef = pr.head?.ref ?? "";
  const botFailure = checkBotExclusions({
    senderLogin,
    authorLogin,
    headRef,
    reviewStandardsSync,
  });
  if (botFailure) return botFailure;

  const dependabotFailure = checkDependabotRouting({
    eventName,
    sender: payload.sender,
    author: pr.user,
  });
  if (dependabotFailure) return dependabotFailure;

  if (!targetsDefaultBranch(pr, payload)) {
    return { proceed: false, reason: "non-default-base" };
  }

  const untrusted = findUntrusted(pr, payload.sender, trustedIds);
  if (untrusted) {
    return {
      proceed: false,
      reason: `untrusted-${untrusted.role}`,
      accountId: untrusted.id,
    };
  }

  const headSha = String(pr.head?.sha ?? "");
  if (!SHA_RE.test(headSha)) {
    return { proceed: false, reason: "invalid-head-sha" };
  }
  return {
    proceed: true,
    reason: reviewStandardsSync ? "standards-sync-needs-review" : "ok",
    prNumber: String(pr.number),
    headSha,
    prAuthor: authorLogin,
    headRef,
    needsHeadLookup: false,
    needsPullRequestCheck: false,
  };
}

async function gateReadyForReview({ decision, options, request }) {
  if (!options.requireChecksForReady || lacksActionsRead(options)) return decision;
  const { repository, runId } = options;
  const checksPassed = await hasPassedChecksRun({
    request,
    repository,
    headSha: decision.headSha,
  });
  if (!checksPassed) {
    return { proceed: false, reason: "checks-not-successful" };
  }
  const reviewed = await isAlreadyReviewed({
    request,
    repository,
    prNumber: decision.prNumber,
    headSha: decision.headSha,
    runId,
  });
  return reviewed ? ALREADY_REVIEWED : decision;
}

function gateReleasedHold({ decision, options }) {
  return !lacksActionsRead(options) && options.hasPassedReview() ? ALREADY_REVIEWED : decision;
}
const GATES = { ready_for_review: gateReadyForReview, unlabeled: gateReleasedHold };

export async function resolveReviewTrigger(options, request) {
  if (options.eventName === "workflow_run") {
    if (lacksActionsRead(options)) {
      throw new Error(
        "Inline resolve-trigger does not support workflow_run without actions: read. Fix: use pr-review-resolve-trigger.yml for workflow_run until callers grant actions: read in contract lockstep.",
      );
    }
    const workflowRun = options.payload?.workflow_run;
    if (workflowRun?.actor?.id === DEPENDABOT_USER_ID) {
      if (workflowRun.status === "completed" && workflowRun.conclusion !== "success") {
        return { proceed: false, reason: "checks-not-successful" };
      }
      const { repository, repositoryId } = options;
      return resolveDependabotReview({
        ...options,
        request,
        validate: (pr) =>
          validateDispatchedPullRequest(pr, {
            repository,
            repositoryId,
            prNumber: pr.number,
          }),
      });
    }
    return resolveWorkflowRunReview({ ...options, request });
  }
  let finalDecision = evaluateReviewTrigger(options);
  const { eventName, repository, payload } = options;
  if (
    eventName === "pull_request" &&
    finalDecision.reason === STANDARDS_SYNC_STOP &&
    (await standardsSyncNeedsReview({
      request,
      repository,
      pullRequest: payload.pull_request,
    }))
  ) {
    finalDecision = evaluateReviewTrigger({ ...options, reviewStandardsSync: true });
  }
  const gate = eventName === "pull_request" && finalDecision.proceed && GATES[payload.action];
  return gate ? await gate({ decision: finalDecision, options, request }) : finalDecision;
}

function createRequest({ apiUrl, token }) {
  return async (route, accept = "application/vnd.github+json") => {
    const response = await fetch(`${apiUrl}${route}`, {
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  };
}

async function fetchPullRequest({ request, repository, prNumber }) {
  try {
    const response = await request(`/repos/${repository}/pulls/${prNumber}`);
    return await response.json();
  } catch (error) {
    throw new Error(`Failed to resolve PR #${prNumber}: ${error.message}`, {
      cause: error,
    });
  }
}

function writeStopOutputs(reason, outputFile) {
  writeGithubOutputs(
    {
      proceed: "false",
      reason,
      "pr-number": "",
      "head-sha": "",
      "pr-author": "",
      "head-ref": "",
    },
    outputFile,
  );
}

const needsDependabotPolicy = (eventName, payload) => {
  if (eventName !== "workflow_run") return false;
  const run = payload.workflow_run;
  if (run?.actor?.id !== DEPENDABOT_USER_ID) return false;
  return !(run.status === "completed" && run.conclusion !== "success");
};

const readPolicyText = (eventName, payload, env, allowWorkflowRun) =>
  allowWorkflowRun && needsDependabotPolicy(eventName, payload)
    ? readFileSync(path.join(env.STANDARDS_DIR, STANDARDS_POLICY_PATH), "utf8")
    : "";

const readTrustedIds = (eventName, env) =>
  eventName === "workflow_dispatch" ? new Set() : loadTrustedList(trustedListPath(env)).ids;

function warnUntrusted({ reason, accountId }) {
  if (!reason.startsWith("untrusted-")) return;
  const fault =
    reason === "untrusted-sender"
      ? "is not on the trusted-actor list; a member who acts on another person's item must be on it"
      : "is neither an organization member nor on the trusted-actor list";
  process.stdout.write(
    `::warning::No review: ${reason}, account id ${accountId ?? "unknown"} ${fault}.\n`,
  );
}

function buildResolveOptions(env, payload) {
  const eventName = env.EVENT_NAME || env.GITHUB_EVENT_NAME || "";
  const allowWorkflowRun = env.ALLOW_WORKFLOW_RUN !== "false";
  return {
    eventName,
    ref: env.GITHUB_REF || "",
    repository: env.GITHUB_REPOSITORY || "",
    repositoryId: env.GITHUB_REPOSITORY_ID || "",
    verifyProceed: env.VERIFY_PROCEED || "",
    isDependabotReviewEnabled: env.DEPENDABOT_REVIEW_ENABLED === "true",
    inputPrNumber: env.INPUT_PR_NUMBER || "",
    inputHeadSha: env.INPUT_HEAD_SHA || "",
    allowWorkflowRun,
    requireChecksForReady: env.REQUIRE_CHECKS_FOR_READY === "true",
    payload,
    trustedIds: readTrustedIds(eventName, env),
    policyText: readPolicyText(eventName, payload, env, allowWorkflowRun),
    runId: Number(env.GITHUB_RUN_ID),
    hasPassedReview: () => hasPassedReview({ env, pr: payload.pull_request }),
  };
}

async function resolveFinalDecision({ decision, request, env }) {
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

export async function main(env = process.env) {
  const payload = env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
    : {};
  const request = createRequest({
    apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    token: env.GH_TOKEN,
  });
  const decision = await resolveReviewTrigger(buildResolveOptions(env, payload), request);

  if (!decision.proceed) {
    warnUntrusted(decision);
    writeStopOutputs(decision.reason, env.GITHUB_OUTPUT);
    return;
  }

  const finalDecision = await resolveFinalDecision({ decision, request, env });
  if (!finalDecision.proceed) {
    writeStopOutputs(finalDecision.reason, env.GITHUB_OUTPUT);
    return;
  }

  writeGithubOutputs(
    {
      proceed: "true",
      reason: finalDecision.reason,
      "pr-number": finalDecision.prNumber,
      "head-sha": finalDecision.headSha,
      "pr-author": finalDecision.prAuthor ?? "",
      "head-ref": finalDecision.headRef ?? "",
    },
    env.GITHUB_OUTPUT,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    process.stderr.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  });
}
