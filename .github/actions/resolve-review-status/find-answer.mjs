// @ts-check
/** @import { PullRequestReview, VerdictFilter } from "./types.ts" */

const VERDICT_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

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
