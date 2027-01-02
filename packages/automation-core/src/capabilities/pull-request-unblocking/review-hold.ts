import {
  CI_STATUS_CHECK_NAME,
  findLatestStickyPrVerdictComment,
  PUBLISH_VERDICT_JOB_NAME,
  type PullRequestCommentRecord,
} from "#shared/code-hosting/index.ts";

const EXACT_VERDICT_CHECKS = [
  PUBLISH_VERDICT_JOB_NAME,
  CI_STATUS_CHECK_NAME,
  "Approve Merge",
  "Record Approval",
  "Report Requested Changes",
] as const;
const REVIEW_STAGE_PREFIXES = [
  "Review Code / ",
  "Review Security / ",
  "Verify Spec / ",
  "Assess Merge Risk / ",
] as const;

function lastLineBreakIndex(value: string): number {
  return Math.max(
    value.lastIndexOf("\n"),
    value.lastIndexOf("\r"),
    value.lastIndexOf("\u2028"),
    value.lastIndexOf("\u2029"),
  );
}

const OUTCOMES_WITHOUT_REPAIR = new Set(["hold", "waiting"]);

export function isReviewOnHold(
  comments: readonly PullRequestCommentRecord[],
  headSha: string,
): boolean {
  const verdict = findLatestStickyPrVerdictComment(comments);
  return (
    headSha !== "" &&
    verdict?.headSha === headSha &&
    OUTCOMES_WITHOUT_REPAIR.has(verdict.marker.meta.outcome ?? "")
  );
}

export function findRejectionBlocker(rejection: {
  readonly comment: string;
  readonly rejectedSha: string;
  readonly headSha: string;
}): string | undefined {
  if (rejection.rejectedSha.toLowerCase() !== rejection.headSha.toLowerCase()) {
    return "The merge was rejected for a commit that is no longer the head";
  }
  return rejection.comment.trim() === ""
    ? "The merge was rejected without a comment. Push a change, or reject with a comment to start a repair."
    : undefined;
}

export function isReviewVerdictCheck(checkName: string): boolean {
  for (const name of EXACT_VERDICT_CHECKS) {
    if (checkName === name || checkName.endsWith(` / ${name}`)) return true;
  }
  const lastBreak = lastLineBreakIndex(checkName);
  for (const prefix of REVIEW_STAGE_PREFIXES) {
    if (lastBreak === -1 && checkName.startsWith(prefix) && checkName.length > prefix.length) {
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
