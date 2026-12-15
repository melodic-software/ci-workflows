import {
  findLatestStickyPrVerdictComment,
  type PullRequestCommentRecord,
} from "#shared/code-hosting/index.ts";

const VERDICT_CHECK_NAME =
  /(?:^| \/ )(?:Publish Pipeline Verdict|CI Status|(?:Review Code|Review Security|Verify Spec) \/ .+)$/u;

/** Whether the newest review verdict that our workflow posted is a hold for exactly this head commit. */
export function isReviewOnHold(
  comments: readonly PullRequestCommentRecord[],
  headSha: string,
): boolean {
  const verdict = findLatestStickyPrVerdictComment(comments);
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
