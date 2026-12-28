export const REVIEW_CALLER_FILE = "on-pull-request-review.yml";
export const REVIEW_CALLER_PATH = `.github/workflows/${REVIEW_CALLER_FILE}`;

const REVIEW_CALLER_JOB_NAME = "Review Pull Request";
export const REVIEW_JOB_PREFIX = `${REVIEW_CALLER_JOB_NAME} / `;

export const PUBLISH_VERDICT_JOB_NAME = "Publish Pipeline Verdict";
export const REVIEW_VERDICT_JOB_NAME = `${REVIEW_JOB_PREFIX}${PUBLISH_VERDICT_JOB_NAME}`;

const RESOLVE_CONTEXT_JOB_NAME = `${REVIEW_JOB_PREFIX}Resolve PR Context`;
export const RESOLVE_CONTEXT_CHECK_NAME = `${RESOLVE_CONTEXT_JOB_NAME} / Resolve`;

export const CI_STATUS_CHECK_NAME = "CI Status";

export function isPostContextReviewJob(name: string): boolean {
  return name.startsWith(REVIEW_JOB_PREFIX) && !isReviewContextJob(name);
}

export function isReviewContextJob(name: string): boolean {
  return name === RESOLVE_CONTEXT_JOB_NAME || name.startsWith(`${RESOLVE_CONTEXT_JOB_NAME} / `);
}
