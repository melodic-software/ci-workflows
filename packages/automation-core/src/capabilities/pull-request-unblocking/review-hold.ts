import {
  findLatestStickyPrVerdictComment,
  type PullRequestCommentRecord,
} from "#shared/code-hosting/index.ts";

const EXACT_VERDICT_CHECKS = ["Publish Pipeline Verdict", "CI Status"] as const;
const REVIEW_STAGE_PREFIXES = [
  "Review Code / ",
  "Review Security / ",
  "Verify Spec / ",
  "Classify Merge Risk / ",
] as const;

function lastLineBreakIndex(value: string): number {
  return Math.max(
    value.lastIndexOf("\n"),
    value.lastIndexOf("\r"),
    value.lastIndexOf("\u2028"),
    value.lastIndexOf("\u2029"),
  );
}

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
  for (const name of EXACT_VERDICT_CHECKS) {
    if (checkName === name || checkName.endsWith(` / ${name}`)) return true;
  }
  const lastBreak = lastLineBreakIndex(checkName);
  for (const prefix of REVIEW_STAGE_PREFIXES) {
    if (
      lastBreak === -1 &&
      checkName.startsWith(prefix) &&
      checkName.length > prefix.length
    ) {
      return true;
    }
    const marker = ` / ${prefix}`;
    const idx = checkName.indexOf(marker, lastBreak + 1);
    if (idx !== -1 && idx + marker.length < checkName.length) {
      return true;
    }
  }
  return false;
}
