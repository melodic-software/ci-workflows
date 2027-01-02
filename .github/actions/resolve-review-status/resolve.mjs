// @ts-check
import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { APPROVAL_DEMANDS } from "#automation-core/code-hosting";
import { writeGithubOutputs } from "#automation-core/runtime";
import {
  describeOutage,
  describeUnreviewed,
  earliestReset,
  LOCAL_REVIEW,
  MERGE_ON_REQUEST,
  NOT_REVIEWED,
} from "#automation-core/types";
import { PR_LABELS } from "#automation-core/work-tracking";

import { parseMergeGroupRef } from "../_review-verdict/merge-queue.mjs";
import { loadTrustedList, STANDARDS_LIST_PATH } from "../check-trusted-trigger/trusted-actors.mjs";
import { readAll, SHA_RE } from "../resolve-pr-review-trigger/eligibility.mjs";
import { hasPassedReview } from "../resolve-pr-review-trigger/passed-review.mjs";
import { createRequest } from "../resolve-pr-review-trigger/request.mjs";
import { readTrustedAnswers } from "./approval.mjs";
import { findEnvironment, isAnswered, readDemand } from "./demand.mjs";
import { createGraphql, readEarlierStatuses } from "./earlier-reviews.mjs";
import { findExemption, POLICY } from "./exemption.mjs";

/** @import { TriggerEvent } from "../check-trusted-trigger/types.ts" */
/** @import { PullComment } from "../automerge-dependabot/types.ts" */
/** @import { ReviewPull } from "../resolve-pr-review-trigger/types.ts" */
/** @import { ApprovalAnswer, CommitStatus, Pull, Report, ReportRequest, Verdict } from "./types.ts" */

const require = createRequire(import.meta.url);
const { readAiVerdicts } = require("../automerge-dependabot/gate.cjs");

const WAITING = "waiting";
const STATUS_WRITER_LOGIN = "melodic-automation-lanes[bot]";
const NO_PASSING_REVIEW =
  "No passing review of the queued commit. Start the review by hand, then queue again.";
const WAITS_FOR_REVIEW_DECISION = "Waits for a person: see the review";
const WAITS_FOR_APPROVAL = "Waits for approval";
const ANSWERS = Object.freeze({
  approved: "Review outcome: approved",
  rejected: "Review outcome: rejected",
});
const UNREAD_DEMAND =
  "It could not be read whether a person must approve this commit. Run this job again.";
/** @type {Readonly<Record<string, string>>} */
const EARLIER_CAUSES = Object.freeze({
  held: "earlier commit was held",
  unknown: "history was rewritten",
});
/** @type {Readonly<Record<Exclude<ReportRequest["noReview"], "">, string>>} */
const NO_REVIEW_REASONS = Object.freeze({
  paused: "workflows are paused",
  off: "AI reviews are switched off",
});
/** @type {Readonly<Record<string, string>>} */
const DECISION_BY_RESULT = Object.freeze({ success: "approved", failure: "rejected" });
/** @type {Readonly<Verdict>} */
const HELD_BY_LABEL = Object.freeze({
  state: "pending",
  description: `Waits for a person: label ${PR_LABELS.NEEDS_HUMAN}`,
});

/** @param {Pull} pull */
const isHeld = ({ labels }) => labels.some(({ name }) => name === PR_LABELS.NEEDS_HUMAN);

/** @param {ReportRequest} params @param {string} route @returns {Promise<Pull>} */
const readPull = async ({ request, repository }, route) =>
  (await request(`/repos/${repository}/${route}`)).json();

/** @param {ReportRequest} params @returns {Promise<Pull | undefined>} */
async function findPull({ request, repository, headSha }) {
  const response = await request(`/repos/${repository}/commits/${headSha}/pulls?per_page=100`);
  /** @type {Pull[]} */
  const pulls = await response.json();
  return pulls.find(
    ({ state, head, base }) =>
      state === "open" &&
      head.sha === headSha &&
      head.repo?.full_name === repository &&
      base.ref === base.repo?.default_branch,
  );
}

/** @param {ReportRequest} params @param {string} sha @returns {Promise<CommitStatus[]>} newest first */
async function readOwnStatuses({ request, repository, statusWriterId }, sha) {
  /** @type {CommitStatus[]} */
  const statuses = await readAll(request, `/repos/${repository}/commits/${sha}/statuses`);
  return statuses.filter(
    ({ context, creator }) => context === POLICY.context && creator?.id === statusWriterId,
  );
}

/** @param {ReportRequest} params @param {Pull} pull @param {Pick<CommitStatus, "description">} passed @returns {Promise<Verdict | null>} */
async function requireApproval(params, pull, passed) {
  /** @type {string | undefined} */
  let environment;
  try {
    environment = await findEnvironment(params);
    const demand = await readDemand(params, pull.number, { canAsk: environment !== "" });
    if (!demand) return null;
    if (isAnswered(demand, await readOwnStatuses(params, pull.head.sha), ANSWERS)) return null;
    const unreviewed = isOutage(passed) ? `${NOT_REVIEWED}. ` : "";
    return {
      state: "pending",
      description: `${WAITS_FOR_APPROVAL}: ${unreviewed}${demand.reason}`,
      demand: demand.reason,
      ...(environment && { approvalEnvironment: environment }),
    };
  } catch (error) {
    if (environment === "") return null;
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::warning::${UNREAD_DEMAND} Cause: ${message}\n`);
    return { state: "pending", description: UNREAD_DEMAND };
  }
}

/** @param {ReportRequest & { mergeGroup: { ref: string, sha: string } }} params @returns {Promise<Report>} */
async function carryToMergeGroup(params) {
  const { mergeGroup } = params;
  const entry = parseMergeGroupRef(mergeGroup.ref);
  if (!entry) throw new Error(`'${mergeGroup.ref}' is not the branch of a merge group`);
  const pull = await readPull(params, `pulls/${entry.ownPr}`);
  const [newest] = await readOwnStatuses(params, pull.head.sha);
  if (params.noReview && !newest && !isHeld(pull)) {
    const description = describeUnreviewed(NO_REVIEW_REASONS[params.noReview]);
    return { prNumber: entry.ownPr, sha: mergeGroup.sha, state: "success", description };
  }
  const isPassed = newest?.state === "success" && !isHeld(pull);
  const open = isPassed && !params.noReview && (await requireApproval(params, pull, newest));
  if (open) {
    return {
      prNumber: entry.ownPr,
      sha: mergeGroup.sha,
      state: open.demand ? "failure" : "pending",
      description: open.demand ? `No approval of this commit: ${open.demand}` : open.description,
    };
  }
  return {
    prNumber: entry.ownPr,
    sha: mergeGroup.sha,
    state: isPassed ? "success" : "failure",
    description: (isPassed && newest.description) || NO_PASSING_REVIEW,
  };
}

/** @param {string} outcome @param {Pull} pull @returns {Verdict} */
function decideReviewed(outcome, pull) {
  const state = Object.hasOwn(POLICY.states, outcome) && POLICY.states[outcome];
  if (!state) throw new Error(`policy.json has no state for review outcome '${outcome}'`);
  if (state === "success" && isHeld(pull)) return HELD_BY_LABEL;
  const description =
    state === "pending" ? WAITS_FOR_REVIEW_DECISION : `Review outcome: ${outcome}`;
  return { state, description };
}

/** @param {string} reason @param {Pull} pull @param {boolean} [mayAutoMerge] @returns {Verdict} */
function allowUnreviewed(reason, pull, mayAutoMerge = false) {
  if (isHeld(pull)) return HELD_BY_LABEL;
  return pull.auto_merge && !mayAutoMerge
    ? {
        state: "pending",
        description: `${NOT_REVIEWED}: ${reason}. Turn off auto-merge, re-run this job, then review locally before merging.`,
      }
    : { state: "success", description: describeUnreviewed(reason) };
}

/** @param {Pick<CommitStatus, "description">} status */
const isLabelHold = ({ description }) => description === HELD_BY_LABEL.description;

/** @param {CommitStatus} status */
const isBlockedByReview = ({ state, description }) =>
  state === "failure" ||
  description === WAITS_FOR_REVIEW_DECISION ||
  description === WAITS_FOR_APPROVAL;

/** @param {CommitStatus} status */
const isAllowedUnreviewed = ({ description }) => Boolean(description?.startsWith(NOT_REVIEWED));

/** @param {Pick<CommitStatus, "description">} status */
const isOutage = ({ description }) =>
  Boolean(description?.includes(NOT_REVIEWED) || description?.startsWith("Waits for quota"));

/** @param {Pick<CommitStatus, "description">} status */
const isDemandHold = ({ description }) =>
  description === UNREAD_DEMAND ||
  Object.values(APPROVAL_DEMANDS).some((reason) => description?.endsWith(reason));

/** @param {Pick<CommitStatus, "description">} status */
const isReviewResult = (status) =>
  !isLabelHold(status) && !isDemandHold(status) && !isOutage(status);

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<"held" | "unknown" | "failed" | "">} what the last review of an earlier commit left open */
async function readEarlierResult(params, pull) {
  const { statuses, isPartial, rewrittenAt } = await readEarlierStatuses({
    ...params,
    number: pull.number,
    context: POLICY.context,
  });
  const last = statuses.find(
    (status) =>
      (!isOutage(status) && !isDemandHold(status)) ||
      Object.values(EARLIER_CAUSES).some((cause) => status.description?.includes(cause)),
  );
  if (last ? last.createdAt <= rewrittenAt : isPartial || rewrittenAt) return "unknown";
  if (last?.state === "PENDING" || last?.description === ANSWERS.rejected) return "held";
  return last?.state === "FAILURE" ? "failed" : "";
}

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decideOutage(params, pull) {
  const { request, repository, headSha, approvalEnvironment } = params;
  const statuses = await readOwnStatuses(params, headSha);
  const reviewed = statuses.find(isReviewResult);
  if (reviewed?.description === WAITS_FOR_APPROVAL && approvalEnvironment && !isHeld(pull)) {
    return { state: "pending", description: WAITS_FOR_APPROVAL, approvalEnvironment };
  }
  if (reviewed && isBlockedByReview(reviewed)) return null;
  /** @type {PullComment[]} */
  const comments = await readAll(request, `/repos/${repository}/issues/${pull.number}/comments`);
  const verdict = readAiVerdicts(comments, headSha).findLast(({ outcome }) => outcome === WAITING);
  const reason = describeOutage({ resetsAt: earliestReset([{ resetsAt: verdict?.resets_at }]) });
  if (isHeld(pull)) return HELD_BY_LABEL;
  const earlier = params.needsApproval ? "" : await readEarlierResult(params, pull);
  const cause = params.needsApproval ? "security-sensitive change" : EARLIER_CAUSES[earlier];
  if (!cause) {
    const verdict = allowUnreviewed(reason, pull);
    return earlier === "failed" && verdict.state === "success"
      ? { ...verdict, description: `${verdict.description} The last review failed.` }
      : verdict;
  }
  const waitsFor = approvalEnvironment ? WAITS_FOR_APPROVAL : "Waits for the AI review";
  return {
    state: "pending",
    description: `${waitsFor}: ${cause}, ${NOT_REVIEWED}, ${reason}`,
    ...(approvalEnvironment && { approvalEnvironment }),
  };
}

/** @param {ReportRequest & { approvalAnswer: ApprovalAnswer }} params @returns {Promise<string>} */
async function readDecision(params) {
  const { request, repository, approvalEnvironment, approvalAnswer, trustedPeople } = params;
  const { runId, result } = approvalAnswer;
  const decision = DECISION_BY_RESULT[result];
  const answers = await readTrustedAnswers({
    get: async (route) => (await request(route)).json(),
    repository,
    runId,
    environment: approvalEnvironment,
    trustedPeople,
  });
  const isAnswered = answers.some(({ state }) => state === decision);
  if (!decision || !isAnswered || !(await findEnvironment(params))) {
    throw new Error(
      `No trusted person answered the request in the environment '${approvalEnvironment}' (job result '${result}'), so the status stays pending. Fix: check the required reviewers of the environment, then run the review again.`,
    );
  }
  return decision;
}

/** @param {ReportRequest & { approvalAnswer: ApprovalAnswer }} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decideAnswered(params, pull) {
  const [newest] = await readOwnStatuses(params, params.headSha);
  const isWaiting =
    newest?.state === "pending" &&
    newest.description?.startsWith(WAITS_FOR_APPROVAL) &&
    newest.target_url?.endsWith(`/actions/runs/${params.approvalAnswer.runId}`);
  return isWaiting ? decideReviewed(await readDecision(params), pull) : null;
}

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decide(params, pull) {
  const { reviewOutcome, approvalEnvironment, approvalAnswer } = params;
  if (approvalAnswer) return decideAnswered({ ...params, approvalAnswer }, pull);
  if (!reviewOutcome) return decideUnreviewed(params, pull);
  if (reviewOutcome === WAITING) return decideOutage(params, pull);
  const verdict = decideReviewed(reviewOutcome, pull);
  return verdict.state === "pending" && approvalEnvironment && !isHeld(pull)
    ? { ...verdict, description: WAITS_FOR_APPROVAL, approvalEnvironment }
    : verdict;
}

/** @param {readonly CommitStatus[]} statuses @param {ReportRequest["noReview"]} noReview */
function findReviewed(statuses, noReview) {
  const isOpen = noReview === "off" ? isOutage : isAllowedUnreviewed;
  return statuses.find(
    (status) => !isLabelHold(status) && !isDemandHold(status) && !isOpen(status),
  );
}

/** @param {{ noReview: Exclude<ReportRequest["noReview"], "">, newest: CommitStatus | undefined, reviewed: CommitStatus | undefined }} found @param {Pull} pull @returns {Verdict | null} */
function decideWithoutReview({ noReview, newest, reviewed }, pull) {
  if (reviewed && newest && isDemandHold(newest)) {
    return { state: "success", description: reviewed.description ?? "" };
  }
  const isSwitchedOff = noReview === "off";
  const isWithdrawn = isSwitchedOff && newest?.state === "pending" && isOutage(newest);
  if (reviewed && !isWithdrawn) return null;
  return allowUnreviewed(NO_REVIEW_REASONS[noReview], pull, isSwitchedOff);
}

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decideUnreviewed(params, pull) {
  const statuses = await readOwnStatuses(params, params.headSha);
  const [newest] = statuses;
  if (isHeld(pull)) return !newest || newest.state === "success" ? HELD_BY_LABEL : null;
  if (newest && isLabelHold(newest) && params.hasPassedReview(pull)) {
    return decideReviewed("pass", pull);
  }
  const reviewed = findReviewed(statuses, params.noReview);
  if (reviewed && reviewed.state !== "success") return null;
  const reason = await findExemption({ ...params, pull });
  if (reason) return { state: "success", description: `No review needed: ${reason}` };
  return params.noReview
    ? decideWithoutReview({ noReview: params.noReview, newest, reviewed }, pull)
    : null;
}

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decideWithDemand(params, pull) {
  const verdict = await decide(params, pull);
  if (params.noReview || params.approvalAnswer) return verdict;
  const settled = verdict ?? (await readOwnStatuses(params, params.headSha))[0];
  const open = settled?.state === "success" && (await requireApproval(params, pull, settled));
  return open || verdict;
}

/** @param {ReportRequest} params @returns {Promise<Report | null>} */
export async function resolveReport(params) {
  const { mergeGroup, headSha } = params;
  if (mergeGroup) return carryToMergeGroup({ ...params, mergeGroup });
  if (!SHA_RE.test(headSha)) throw new Error(`'${headSha}' is not a full commit SHA`);
  const found = await findPull(params);
  if (!found) return null;
  const pull = await readPull(params, `pulls/${found.number}`);
  if (pull.head.sha !== headSha) return null;
  const verdict = await decideWithDemand(params, pull);
  return verdict && { prNumber: found.number, sha: headSha, ...verdict };
}

/** @param {Report | null} report @param {boolean} isAnswer @returns {string} */
export function describeReport(report, isAnswer) {
  if (report) return JSON.stringify(report);
  return isAnswer
    ? "::warning::The answer was not recorded, because the commit no longer waits for this request. Fix: start a new review."
    : "No review status to report";
}

/** @param {Report | null} report @returns {string} the job summary of a change that no AI reviewed, or nothing */
export function describeLocalReview(report) {
  if (!report?.description.includes(NOT_REVIEWED)) return "";
  const next = report.state === "success" ? ` ${MERGE_ON_REQUEST}` : "";
  return `**${report.description}**\n\n${LOCAL_REVIEW}${next}\n`;
}

/** @param {Report | null} report @returns {string} why a person is asked to approve, for the job summary, or nothing */
export function describeDemand(report) {
  if (!report?.demand) return "";
  const next = report.approvalEnvironment
    ? "Approve or reject the request that waits in this run."
    : "Nobody can be asked, because the approval environment has no required reviewer or does not exist. Fix: restore it, then start `On Pull Request Review` by hand for this pull request.";
  return `**A person must approve commit ${report.sha.slice(0, 7)}.** ${report.demand} ${next}\n\n`;
}

/** @param {string} text @param {string} [summaryFile] */
function writeJobSummary(text, summaryFile = os.devNull) {
  appendFileSync(summaryFile, text);
}

/** @param {string} value @returns {ReportRequest["noReview"]} */
function readNoReview(value) {
  if (value === "" || value === "paused" || value === "off") return value;
  throw new Error(`no-review is '${value}'. Fix: pass paused, off or nothing.`);
}

/** @param {NodeJS.ProcessEnv} env */
async function main(env) {
  /** @type {TriggerEvent} */
  const { workflow_run: run, pull_request: labeled } = JSON.parse(
    readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"),
  );
  const standardsDir = env.STANDARDS_DIR ?? "";
  const { humans, logins } = loadTrustedList(path.join(standardsDir, STANDARDS_LIST_PATH));
  const statusWriterId = logins.get(STATUS_WRITER_LOGIN);
  if (statusWriterId === undefined) {
    throw new Error(`${STANDARDS_LIST_PATH} in standards has no ${STATUS_WRITER_LOGIN}`);
  }
  const report = await resolveReport({
    graphql: createGraphql({ url: env.GITHUB_GRAPHQL_URL ?? "", token: env.GH_TOKEN }),
    request: createRequest({ apiUrl: env.GITHUB_API_URL ?? "", token: env.GH_TOKEN }),
    repository: env.GITHUB_REPOSITORY ?? "",
    reviewOutcome: env.REVIEW_OUTCOME ?? "",
    noReview: readNoReview(env.NO_REVIEW ?? ""),
    approvalEnvironment: env.APPROVAL_ENVIRONMENT ?? "",
    needsApproval: env.NEEDS_APPROVAL !== "false",
    approvalAnswer: env.APPROVAL_RESULT
      ? { runId: env.GITHUB_RUN_ID ?? "", result: env.APPROVAL_RESULT }
      : null,
    headSha: env.HEAD_SHA || run?.head_sha || labeled?.head?.sha || "",
    mergeGroup:
      run?.event === "merge_group" ? { ref: run.head_branch ?? "", sha: run.head_sha ?? "" } : null,
    statusWriterId,
    trustedPeople: humans,
    standardsDir,
    hasPassedReview: (pr) => hasPassedReview({ env, pr: /** @type {ReviewPull} */ (pr) }),
  });
  process.stdout.write(`${describeReport(report, Boolean(env.APPROVAL_RESULT))}\n`);
  writeJobSummary(describeDemand(report) + describeLocalReview(report), env.GITHUB_STEP_SUMMARY);
  writeGithubOutputs(
    {
      context: POLICY.context,
      state: report?.state,
      description: report?.description,
      sha: report?.sha,
      "pr-number": report?.prNumber,
      "approval-environment": report?.approvalEnvironment,
    },
    env.GITHUB_OUTPUT,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.env).catch((error) => {
    process.stderr.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  });
}
