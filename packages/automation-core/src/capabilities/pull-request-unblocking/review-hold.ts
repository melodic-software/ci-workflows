import {
  findLatestStickyPrVerdictComment,
  type PullRequestCommentRecord,
} from "#shared/code-hosting/index.ts";

const VERDICT_BOTS = ["github-actions[bot]", "melodic-automation-lanes[bot]"];

const VERDICT_CHECK_NAME =
  /(?:^| \/ )(?:Publish Pipeline Verdict|CI Status|(?:Review Code|Review Security|Verify Spec) \/ .+)$/u;

/** Whether our bots' newest review verdict is a hold for exactly this head commit. */
export function isReviewOnHold(
  comments: readonly PullRequestCommentRecord[],
  headSha: string,
): boolean {
  const verdict = findLatestStickyPrVerdictComment(comments, VERDICT_BOTS);
  return (
    headSha !== "" &&
    verdict?.headSha === headSha &&
    verdict.marker.meta.outcome === "hold"
  );
}

/**
 * Whether a check only repeats the review verdict: the jobs of `review-pull-request.yml` that
 * review or publish, and `CI Status`, which reports the result of other checks.
 */
export function isReviewVerdictCheck(checkName: string): boolean {
  return VERDICT_CHECK_NAME.test(checkName);
}
