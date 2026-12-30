// @ts-check
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";
import { PR_LABELS } from "#automation-core/work-tracking";

import { parseMergeGroupRef } from "../_review-verdict/merge-queue.mjs";
import { loadTrustedList, STANDARDS_LIST_PATH } from "../check-trusted-trigger/trusted-actors.mjs";
import { readAll, SHA_RE } from "../resolve-pr-review-trigger/eligibility.mjs";
import { hasPassedReview } from "../resolve-pr-review-trigger/passed-review.mjs";
import { createRequest } from "../resolve-pr-review-trigger/resolve.mjs";
import { findExemption, POLICY } from "./exemption.mjs";

/** @import { TriggerEvent } from "../check-trusted-trigger/types.ts" */
/** @import { ReviewPull } from "../resolve-pr-review-trigger/types.ts" */
/** @import { CommitStatus, Pull, Report, ReportRequest, Verdict } from "./types.ts" */

const STATUS_WRITER_LOGIN = "melodic-automation-lanes[bot]";
const NOT_REVIEWED =
  "No passing review of the queued commit. Start the review by hand, then queue again.";
const WAITS_FOR_REVIEW_DECISION = "Waits for a person: see the review";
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
  const { mergeGroup, reviewOutcome, headSha } = params;
  if (mergeGroup) return carryToMergeGroup({ ...params, mergeGroup });
  if (!SHA_RE.test(headSha)) throw new Error(`'${headSha}' is not a full commit SHA`);
  const found = await findPull(params);
  if (!found) return null;
  const pull = await readPull(params, `pulls/${found.number}`);
  if (pull.head.sha !== headSha) return null;
  const verdict = reviewOutcome
    ? decideReviewed(reviewOutcome, pull)
    : await decideUnreviewed(params, pull);
  return verdict && { prNumber: found.number, sha: headSha, ...verdict };
}

/** @param {NodeJS.ProcessEnv} env */
async function main(env) {
  /** @type {TriggerEvent} */
  const { workflow_run: run, pull_request: labeled } = JSON.parse(
    readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"),
  );
  const standardsDir = env.STANDARDS_DIR ?? "";
  const { logins } = loadTrustedList(path.join(standardsDir, STANDARDS_LIST_PATH));
  const statusWriterId = logins.get(STATUS_WRITER_LOGIN);
  if (statusWriterId === undefined) {
    throw new Error(`${STANDARDS_LIST_PATH} in standards has no ${STATUS_WRITER_LOGIN}`);
  }
  const report = await resolveReport({
    request: createRequest({ apiUrl: env.GITHUB_API_URL ?? "", token: env.GH_TOKEN }),
    repository: env.GITHUB_REPOSITORY ?? "",
    reviewOutcome: env.REVIEW_OUTCOME ?? "",
    headSha: env.HEAD_SHA || run?.head_sha || labeled?.head?.sha || "",
    mergeGroup:
      run?.event === "merge_group" ? { ref: run.head_branch ?? "", sha: run.head_sha ?? "" } : null,
    statusWriterId,
    standardsDir,
    hasPassedReview: (pr) => hasPassedReview({ env, pr: /** @type {ReviewPull} */ (pr) }),
  });
  process.stdout.write(`${report ? JSON.stringify(report) : "No review status to report"}\n`);
  writeGithubOutputs(
    {
      context: POLICY.context,
      state: report?.state,
      description: report?.description,
      sha: report?.sha,
      "pr-number": report?.prNumber,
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
