// @ts-check
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";
import { describeWait, earliestReset } from "#automation-core/types";
import { PR_LABELS } from "#automation-core/work-tracking";

import { hasRequiredReviewer } from "../../scripts/find-approval-environment.mjs";
import { parseMergeGroupRef } from "../_review-verdict/merge-queue.mjs";
import { loadTrustedList, STANDARDS_LIST_PATH } from "../check-trusted-trigger/trusted-actors.mjs";
import { readAll, SHA_RE } from "../resolve-pr-review-trigger/eligibility.mjs";
import { hasPassedReview } from "../resolve-pr-review-trigger/passed-review.mjs";
import { createRequest } from "../resolve-pr-review-trigger/resolve.mjs";
import { findExemption, POLICY } from "./exemption.mjs";

/** @import { TriggerEvent } from "../check-trusted-trigger/types.ts" */
/** @import { PullComment } from "../automerge-dependabot/types.ts" */
/** @import { ReviewPull } from "../resolve-pr-review-trigger/types.ts" */
/** @import { ApprovalAnswer, CommitStatus, Pull, Report, ReportRequest, RunApproval, Verdict } from "./types.ts" */

const require = createRequire(import.meta.url);
const { readAiVerdicts } = require("../automerge-dependabot/gate.cjs");

const WAITING = "waiting";
const STATUS_WRITER_LOGIN = "melodic-automation-lanes[bot]";
const NOT_REVIEWED =
  "No passing review of the queued commit. Start the review by hand, then queue again.";
const WAITS_FOR_REVIEW_DECISION = "Waits for a person: see the review";
const WAITS_FOR_APPROVAL = "Waits for approval";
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

/** @param {ReportRequest & { mergeGroup: { ref: string, sha: string } }} params @returns {Promise<Report>} */
async function carryToMergeGroup(params) {
  const { mergeGroup } = params;
  const entry = parseMergeGroupRef(mergeGroup.ref);
  if (!entry) throw new Error(`'${mergeGroup.ref}' is not the branch of a merge group`);
  const pull = await readPull(params, `pulls/${entry.ownPr}`);
  const [newest] = await readOwnStatuses(params, pull.head.sha);
  const isPassed = newest?.state === "success" && !isHeld(pull);
  return {
    prNumber: entry.ownPr,
    sha: mergeGroup.sha,
    state: isPassed ? "success" : "failure",
    description: (isPassed && newest.description) || NOT_REVIEWED,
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

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<string>} */
async function describeQuotaWait({ request, repository, headSha }, { number }) {
  /** @type {PullComment[]} */
  const comments = await readAll(request, `/repos/${repository}/issues/${number}/comments`);
  const verdict = readAiVerdicts(comments, headSha).findLast(({ outcome }) => outcome === WAITING);
  return describeWait({ resetsAt: earliestReset([{ resetsAt: verdict?.resets_at }]) });
}

/** @param {ReportRequest} params @returns {Promise<boolean>} */
async function stillAsksForApproval({ request, repository, approvalEnvironment }) {
  const route = `/repos/${repository}/environments/${encodeURIComponent(approvalEnvironment)}`;
  return hasRequiredReviewer(await (await request(route)).json());
}

/** @param {ReportRequest & { approvalAnswer: ApprovalAnswer }} params @returns {Promise<string>} */
async function readDecision(params) {
  const { request, repository, approvalEnvironment, approvalAnswer, trustedPeople } = params;
  const { runId, result } = approvalAnswer;
  const decision = DECISION_BY_RESULT[result];
  const response = await request(`/repos/${repository}/actions/runs/${runId}/approvals`);
  /** @type {RunApproval[]} */
  const approvals = await response.json();
  const answers = approvals.filter(({ environments }) =>
    environments.some(({ name }) => name === approvalEnvironment),
  );
  // Why: a rerun keeps the answers of earlier attempts, so one trusted answer must not vouch for another.
  const isAnswered =
    answers.every(({ user }) => trustedPeople.has(user?.id ?? 0)) &&
    answers.some(({ state }) => state === decision);
  // Why: a job gets through an environment that lost its reviewer, also with an older answer.
  if (!decision || !isAnswered || !(await stillAsksForApproval(params))) {
    throw new Error(
      `No trusted person answered the request in the environment '${approvalEnvironment}' (job result '${result}'), so the status stays pending. Fix: check the required reviewers of the environment, then run the review again.`,
    );
  }
  return decision;
}

/** @param {ReportRequest & { approvalAnswer: ApprovalAnswer }} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decideAnswered(params, pull) {
  const [newest] = await readOwnStatuses(params, params.headSha);
  // Why: a later review of the same commit may have ended while this request still waited.
  const isWaiting =
    newest?.state === "pending" &&
    newest.description === WAITS_FOR_APPROVAL &&
    newest.target_url?.endsWith(`/actions/runs/${params.approvalAnswer.runId}`);
  return isWaiting ? decideReviewed(await readDecision(params), pull) : null;
}

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decide(params, pull) {
  const { reviewOutcome, approvalEnvironment, approvalAnswer } = params;
  if (approvalAnswer) return decideAnswered({ ...params, approvalAnswer }, pull);
  if (!reviewOutcome) return decideUnreviewed(params, pull);
  const verdict = decideReviewed(reviewOutcome, pull);
  if (reviewOutcome === WAITING) {
    return { ...verdict, description: await describeQuotaWait(params, pull) };
  }
  return verdict.state === "pending" && approvalEnvironment && !isHeld(pull)
    ? { ...verdict, description: WAITS_FOR_APPROVAL, approvalEnvironment }
    : verdict;
}

/** @param {ReportRequest} params @param {Pull} pull @returns {Promise<Verdict | null>} */
async function decideUnreviewed(params, pull) {
  const statuses = await readOwnStatuses(params, params.headSha);
  const [newest] = statuses;
  if (isHeld(pull)) return !newest || newest.state === "success" ? HELD_BY_LABEL : null;
  const isLabelHold = (/** @type {CommitStatus} */ { description }) =>
    description === HELD_BY_LABEL.description;
  if (newest && isLabelHold(newest) && params.hasPassedReview(pull)) {
    return decideReviewed("pass", pull);
  }
  // Why: a person can start the review of an exempt pull request, and its failure or hold must stay.
  const reviewed = statuses.find((status) => !isLabelHold(status));
  if (reviewed && reviewed.state !== "success") return null;
  const reason = await findExemption({ ...params, pull });
  return reason ? { state: "success", description: `No review needed: ${reason}` } : null;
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
  const verdict = await decide(params, pull);
  return verdict && { prNumber: found.number, sha: headSha, ...verdict };
}

/** @param {Report | null} report @param {boolean} isAnswer @returns {string} */
export function describeReport(report, isAnswer) {
  if (report) return JSON.stringify(report);
  return isAnswer
    ? "::warning::The answer was not recorded, because the commit no longer waits for this request. Fix: start a new review."
    : "No review status to report";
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
    request: createRequest({ apiUrl: env.GITHUB_API_URL ?? "", token: env.GH_TOKEN }),
    repository: env.GITHUB_REPOSITORY ?? "",
    reviewOutcome: env.REVIEW_OUTCOME ?? "",
    approvalEnvironment: env.APPROVAL_ENVIRONMENT ?? "",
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
