// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { DEPENDABOT_USER_ID, DEPENDABOT_USER_LOGIN } from "#automation-core/code-hosting";
import { writeGithubOutputs } from "#automation-core/runtime";

import { loadTrustedList, trustedListPath } from "../check-trusted-trigger/trusted-actors.mjs";
import { resolveDependabotReview } from "./dependabot-review.mjs";
import {
  evaluateWorkflowDispatch,
  resolveFinalDecision,
  validateDispatchedPullRequest,
} from "./dispatch.mjs";
import {
  findUntrusted,
  isHoldRelease,
  isReleaseBotPr,
  isSameRepository,
  isStandardsSyncBotPr,
  SHA_RE,
  STANDARDS_SYNC_STOP,
  stopIfHeld,
  stopIfNotOpen,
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

export { validateDispatchedPullRequest };

/** @import { BotBranch, Options, Request, Decision, Stop, GateArgs, Gates } from "./types.ts" */
/** @import { PullPayload, Routing, ReadPolicyText, RequestConfig } from "./types.ts" */
/** @import { TriggerEvent, TrustedList } from "../check-trusted-trigger/types.ts" */

export const STANDARDS_POLICY_PATH = "components/dependabot-policy/policy.json";
/** @param {Options} params */
const lacksActionsRead = ({ allowWorkflowRun: isAllowed = true }) => !isAllowed;

/** @param {PullPayload} params @returns {Stop | null} */
function checkPullRequestPayload({ pr, payload, repository, repositoryId }) {
  const notOpen = stopIfNotOpen(pr);
  if (notOpen) return notOpen;
  if (!isSameRepository(pr, repository, repositoryId)) {
    return { proceed: false, reason: "cross-repository-pr" };
  }
  if (pr.draft) {
    return { proceed: false, reason: "draft-pr" };
  }
  if (payload.action === "edited" && !payload.changes?.base) {
    return { proceed: false, reason: "non-base-edit" };
  }
  if (payload.action === "labeled") {
    return { proceed: false, reason: "label-added" };
  }
  if (payload.action === "unlabeled" && !isHoldRelease(payload)) {
    return { proceed: false, reason: "unrelated-unlabel" };
  }
  return stopIfHeld(pr, payload.action === "unlabeled" ? "reviewOnUnlabel" : "reviewOnPush");
}

/** @param {Routing} params @returns {Stop | null} */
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

/** @param {BotBranch & { reviewStandardsSync: boolean }} params @returns {Stop | null} */
function checkBotExclusions({ senderLogin, authorLogin, headRef, reviewStandardsSync }) {
  if (isReleaseBotPr({ senderLogin, authorLogin, headRef })) {
    return { proceed: false, reason: "release-bot-pr" };
  }
  if (!reviewStandardsSync && isStandardsSyncBotPr({ senderLogin, authorLogin, headRef })) {
    return { proceed: false, reason: STANDARDS_SYNC_STOP };
  }
  return null;
}

/** @param {Options} options @returns {Decision} */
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
    return evaluateWorkflowDispatch({ ref, verifyProceed, inputPrNumber, inputHeadSha });
  }
  if (eventName !== "pull_request" && eventName !== "pull_request_target") {
    return { proceed: false, reason: "unsupported-event" };
  }

  const pr = payload.pull_request;
  if (!pr) {
    return { proceed: false, reason: "missing-pull-request" };
  }
  const payloadFailure = checkPullRequestPayload({ pr, payload, repository, repositoryId });
  if (payloadFailure) return payloadFailure;

  const senderLogin = payload.sender?.login ?? "";
  const authorLogin = pr.user?.login ?? "";
  const headRef = pr.head?.ref ?? "";
  const botFailure = checkBotExclusions({ senderLogin, authorLogin, headRef, reviewStandardsSync });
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
    return { proceed: false, reason: `untrusted-${untrusted.role}`, accountId: untrusted.id };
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

/** @param {Options} options */
const demandsPassedChecks = (options) =>
  options.requireChecksForReady && !lacksActionsRead(options);

/** @param {GateArgs} params @returns {Promise<Decision>} */
async function gatePassedChecks({ decision, options, request }) {
  if (!demandsPassedChecks(options)) return decision;
  const { repository } = options;
  const checksPassed = await hasPassedChecksRun({ request, repository, headSha: decision.headSha });
  return checksPassed ? decision : { proceed: false, reason: "checks-not-successful" };
}

/** @param {GateArgs} params @returns {Promise<Decision>} */
async function gateNewReview({ decision, options, request }) {
  const checked = await gatePassedChecks({ decision, options, request });
  if (!checked.proceed || !demandsPassedChecks(options)) return checked;
  const { repository, runId } = options;
  const reviewed = await isAlreadyReviewed({
    request,
    repository,
    prNumber: decision.prNumber,
    headSha: decision.headSha,
    runId,
  });
  return reviewed ? ALREADY_REVIEWED : decision;
}

/** @param {GateArgs} params @returns {Promise<Decision>} */
async function gateReleasedHold({ decision, options, request }) {
  if (!lacksActionsRead(options) && options.hasPassedReview()) return ALREADY_REVIEWED;
  return gatePassedChecks({ decision, options, request });
}

/** @type {Gates} */
const GATES = {
  ready_for_review: gateNewReview,
  edited: gateNewReview,
  unlabeled: gateReleasedHold,
};

/** @param {Options} options @param {Request} request @returns {Promise<Decision>} */
export async function resolveReviewTrigger(options, request) {
  if (options.eventName === "workflow_run") {
    if (lacksActionsRead(options)) {
      throw new Error(
        "Inline resolve-trigger does not support workflow_run without actions: read. Fix: use pr-review-resolve-trigger.yml for workflow_run until callers grant actions: read in contract lockstep.",
      );
    }
    const workflowRun = options.payload?.workflow_run;
    const isReviewEvent = workflowRun?.event === "pull_request_review";
    if (workflowRun?.actor?.id === DEPENDABOT_USER_ID && !isReviewEvent) {
      if (workflowRun.status === "completed" && workflowRun.conclusion !== "success") {
        return { proceed: false, reason: "checks-not-successful" };
      }
      const { repository, repositoryId } = options;
      return resolveDependabotReview({
        ...options,
        request,
        validate: (pr) =>
          validateDispatchedPullRequest(pr, { repository, repositoryId, prNumber: pr.number }),
      });
    }
    return resolveWorkflowRunReview({ ...options, request });
  }
  let finalDecision = evaluateReviewTrigger(options);
  const { eventName, repository, payload } = options;
  if (
    eventName === "pull_request" &&
    finalDecision.reason === STANDARDS_SYNC_STOP &&
    payload.pull_request &&
    (await standardsSyncNeedsReview({ request, repository, pullRequest: payload.pull_request }))
  ) {
    finalDecision = evaluateReviewTrigger({ ...options, reviewStandardsSync: true });
  }
  if (eventName !== "pull_request" || !finalDecision.proceed) return finalDecision;
  const gate = GATES[String(payload.action)];
  return gate ? await gate({ decision: finalDecision, options, request }) : finalDecision;
}

/** @param {RequestConfig} config @returns {Request} */
export function createRequest({ apiUrl, token }) {
  return async (route, accept = "application/vnd.github+json") => {
    const response = await fetch(`${apiUrl}${route}`, {
      headers: { accept, authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) {
      const { status } = response;
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    }
    return response;
  };
}

/** @param {string} reason @param {string | undefined} outputFile */
function writeStopOutputs(reason, outputFile) {
  writeGithubOutputs(
    { proceed: "false", reason, "pr-number": "", "head-sha": "", "pr-author": "", "head-ref": "" },
    outputFile,
  );
}

/** @param {string} eventName @param {TriggerEvent} payload */
const needsDependabotPolicy = (eventName, payload) => {
  if (eventName !== "workflow_run") return false;
  const run = payload.workflow_run;
  if (run?.actor?.id !== DEPENDABOT_USER_ID) return false;
  return !(run.status === "completed" && run.conclusion !== "success");
};

/** @type {ReadPolicyText} */
const readPolicyText = (eventName, payload, env, allowWorkflowRun) =>
  allowWorkflowRun && needsDependabotPolicy(eventName, payload)
    ? readFileSync(
        path.join(/** @type {string} */ (env.STANDARDS_DIR), STANDARDS_POLICY_PATH),
        "utf8",
      )
    : "";

/** @param {string} eventName @param {NodeJS.ProcessEnv} env @returns {Pick<TrustedList, "ids" | "humans">} */
const readTrustedAccounts = (eventName, env) =>
  eventName === "workflow_dispatch"
    ? { ids: new Set(), humans: new Set() }
    : loadTrustedList(trustedListPath(env));

/** @param {Stop} params */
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

/** @param {NodeJS.ProcessEnv} env @param {Options["payload"]} payload @returns {Options} */
function buildResolveOptions(env, payload) {
  const eventName = env.EVENT_NAME || env.GITHUB_EVENT_NAME || "";
  const allowWorkflowRun = env.ALLOW_WORKFLOW_RUN !== "false";
  const { ids: trustedIds, humans: trustedPeople } = readTrustedAccounts(eventName, env);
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
    trustedIds,
    trustedPeople,
    policyText: readPolicyText(eventName, payload, env, allowWorkflowRun),
    runId: Number(env.GITHUB_RUN_ID),
    hasPassedReview: () =>
      payload.pull_request !== undefined && hasPassedReview({ env, pr: payload.pull_request }),
  };
}

export async function main(env = process.env) {
  /** @type {Options["payload"]} */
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
