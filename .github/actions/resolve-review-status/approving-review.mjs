// @ts-check
import { isPostContextReviewJob, REVIEW_JOB_PREFIX } from "#automation-core/code-hosting";

import constants from "../automerge-dependabot/constants.cjs";
import { readAll } from "../resolve-pr-review-trigger/eligibility.mjs";

/** @import { CommitStatus, NewestReviewRequest, OwnRun, PullRequestReview, ReviewAnswer, ReviewEvent, Verdict, VerdictFilter } from "./types.ts" */
/** @import { Reader } from "../resolve-pr-review-trigger/types.ts" */
/** @import { Jobs } from "../check-trusted-trigger/types.ts" */

export const WAITS_FOR_APPROVING_REVIEW = "Waits for an approving review";
const MERGES_AFTERWARDS = `${WAITS_FOR_APPROVING_REVIEW}, then merges`;
const APPROVED = "Approving review submitted";
export const CHANGES_REQUESTED = "Changes requested in a review";
export const CHANGES_REQUESTED_JOB_NAME = "Report Requested Changes";

const VERDICT_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const PAGE_SIZE = 100;
const MAX_RUN_PAGES = 10;

/**
 * The answer of the trusted people to one commit. Only the newest verdict of each person counts,
 * and a request for changes comes before an approval by somebody else.
 * @param {PullRequestReview[]} reviews oldest first, as GitHub lists them
 * @param {VerdictFilter} filter
 * @returns {PullRequestReview | undefined}
 */
export function findAnswer(reviews, { trustedPeople, headSha }) {
  /** @type {Map<number, PullRequestReview>} */
  const newest = new Map();
  for (const review of reviews) {
    const id = review.user?.id ?? 0;
    if (!trustedPeople.has(id) || !VERDICT_STATES.has(review.state)) continue;
    newest.delete(id);
    newest.set(id, review);
  }
  const verdicts = [...newest.values()].filter(({ commit_id }) => commit_id === headSha);
  return (
    verdicts.findLast(({ state }) => state === "CHANGES_REQUESTED") ??
    verdicts.findLast(({ state }) => state === "APPROVED")
  );
}

/** @param {ReviewAnswer} params @returns {Promise<PullRequestReview | undefined>} */
async function readAnswer({ request, repository, number, ...filter }) {
  return findAnswer(await readAll(request, `/repos/${repository}/pulls/${number}/reviews`), filter);
}

/** @param {PullRequestReview} review @returns {Verdict} */
const requestedChanges = ({ body }) => ({
  state: "failure",
  description: CHANGES_REQUESTED,
  changesRequested: Boolean(body?.trim()),
});

/** @param {boolean} startsMerge @returns {Verdict} */
const approved = (startsMerge) => ({ state: "success", description: APPROVED, startsMerge });

/** @param {ReviewAnswer & { mergeAfterApproval: boolean }} params @returns {Promise<Verdict>} the status after an AI review that ended in a hold */
export async function decideHold({ mergeAfterApproval, ...params }) {
  const answer = await readAnswer(params);
  if (answer?.state === "CHANGES_REQUESTED") return requestedChanges(answer);
  if (answer) return approved(mergeAfterApproval);
  const description = mergeAfterApproval ? MERGES_AFTERWARDS : WAITS_FOR_APPROVING_REVIEW;
  return { state: "pending", description };
}

/** @param {Pick<CommitStatus, "description">} [status] */
const isAnswered = (status) =>
  status?.description === APPROVED || status?.description === CHANGES_REQUESTED;

/** @param {Reader} reader @param {string} since @returns {Promise<OwnRun[] | undefined>} nothing when there are more runs than GitHub lists */
async function listRunsSince({ request, repository }, since) {
  /** @type {OwnRun[]} */
  const runs = [];
  const route = `/repos/${repository}/actions/workflows/${constants.REVIEW_WORKFLOW_FILE}/runs?created=${encodeURIComponent(`>=${since}`)}&per_page=${PAGE_SIZE}`;
  for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
    /** @type {{ workflow_runs: OwnRun[] }} */
    const { workflow_runs: listed } = await (await request(`${route}&page=${page}`)).json();
    runs.push(...listed);
    if (listed.length < PAGE_SIZE) return runs;
  }
  return undefined;
}

/** @param {Reader} reader @param {OwnRun} run */
async function hasStartedReview({ request, repository }, run) {
  const response = await request(`/repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`);
  /** @type {Jobs} */
  const { jobs } = await response.json();
  return jobs.some(
    ({ name = "", conclusion }) =>
      conclusion !== "skipped" &&
      (run.status === "completed"
        ? isPostContextReviewJob(name)
        : name.startsWith(REVIEW_JOB_PREFIX)),
  );
}

/** @param {CommitStatus} status */
const runIdOf = ({ target_url: url }) => /\/actions\/runs\/(\d+)$/u.exec(url ?? "")?.[1];

/** @param {Reader} reader @param {string} headSha @returns {Promise<string[]>} when GitHub first saw the commit, before every review of it, also one that is started again */
async function readCheckTimes({ request, repository }, headSha) {
  const route = `/repos/${repository}/commits/${headSha}/check-suites?per_page=${PAGE_SIZE}`;
  /** @type {{ check_suites: { created_at: string }[] }} */
  const { check_suites: suites } = await (await request(route)).json();
  return suites.map(({ created_at }) => created_at);
}

/** @param {NewestReviewRequest} params */
async function isFromNewestReview({ statuses, result, headSha, number, ...reader }) {
  const written = statuses.filter(
    ({ state, description }) => state === result.state && description === result.description,
  );
  const { request, repository } = reader;
  /** @type {Map<number, OwnRun>} */
  const runs = new Map();
  for (const id of new Set(written.flatMap((status) => runIdOf(status) ?? []))) {
    /** @type {OwnRun} */
    const run = await (await request(`/repos/${repository}/actions/runs/${id}`)).json();
    runs.set(run.id, run);
  }
  const starts = [...runs.values()].map(({ created_at }) => created_at);
  const [since] = [...starts, ...(await readCheckTimes(reader, headSha))].sort((a, b) =>
    a.localeCompare(b),
  );
  const later = since && (await listRunsSince(reader, since));
  if (!later) return false;
  for (const run of later) {
    const isOfCommit =
      run.head_sha === headSha ||
      run.display_title.includes(headSha) ||
      run.display_title === `${constants.PULL_REQUEST_REVIEW_TITLE}${number}`;
    if (isOfCommit) runs.set(run.id, run);
  }
  const newestFirst = [...runs.values()].sort((a, b) =>
    b.run_started_at.localeCompare(a.run_started_at),
  );
  for (const run of newestFirst) {
    if (!(await hasStartedReview(reader, run))) continue;
    return written.some(
      (status) =>
        runIdOf(status) === String(run.id) &&
        Date.parse(status.created_at) >= Date.parse(run.run_started_at),
    );
  }
  return result.state === "success";
}

/**
 * The status after a review was submitted or dismissed, or nothing when it changes nothing.
 * @param {ReviewEvent} params
 * @returns {Promise<Verdict | null>}
 */
export async function decideReviewEvent({ statuses, isLabelHold, ...params }) {
  const [newest] = statuses;
  const answer = await readAnswer(params);
  if (answer?.state === "CHANGES_REQUESTED") {
    const isRecorded =
      newest?.description === CHANGES_REQUESTED &&
      Date.parse(newest.created_at) >= Date.parse(answer.submitted_at);
    return isRecorded ? null : requestedChanges(answer);
  }
  const result = statuses.find((status) => !isLabelHold(status) && !isAnswered(status));
  if (!result) return null;
  const isReleased =
    answer !== undefined &&
    result.state === "pending" &&
    Boolean(result.description?.startsWith(WAITS_FOR_APPROVING_REVIEW));
  if (isReleased ? newest?.description === APPROVED : !isAnswered(newest)) return null;
  const verdict = isReleased
    ? approved(result.description === MERGES_AFTERWARDS)
    : /** @type {Verdict} */ ({ state: result.state, description: result.description ?? "" });
  if (verdict.state !== "success") return verdict;
  if (await isFromNewestReview({ ...params, statuses, result })) return verdict;
  process.stdout.write(
    "::warning::The review did not change the status, because the newest AI review of this commit is running or left no result. Fix: wait for it, or start the AI review by hand. An approving review of this commit then counts.\n",
  );
  return null;
}
