// @ts-check
import process from "node:process";

import { DEPENDABOT_USER_ID } from "#automation-core/code-hosting";

import { createGhClient } from "../_review-verdict/gh-client.mjs";
import { proveReviewed } from "../_review-verdict/verify-verdict.mjs";
import { trustedListPath } from "../check-trusted-trigger/trusted-actors.mjs";

/** @import { WorkflowRun } from "../check-trusted-trigger/types.ts" */
/** @import { Gh } from "../_review-verdict/types.ts" */
/** @import { ReviewPull } from "./types.ts" */

/** @param {WorkflowRun} run @param {number} runId */
const isFirstAttemptOf = (run, runId) => run.id === runId && run.run_attempt === 1;

/** @param {Gh} gh @param {number} runId @returns {Gh} */
const withoutOwnRun = (gh, runId) => ({
  ...gh,
  rest(...request) {
    const answer = gh.rest(...request);
    if (!answer.workflow_runs) return answer;
    const others = answer.workflow_runs.filter((run) => !isFirstAttemptOf(run, runId));
    return { ...answer, workflow_runs: others };
  },
});

/** @param {{ env: NodeJS.ProcessEnv, pr: ReviewPull, gh?: Gh }} params */
export function hasPassedReview({ env, pr, gh = createGhClient() }) {
  try {
    const refusal = proveReviewed({
      gh: withoutOwnRun(gh, Number(env.GITHUB_RUN_ID)),
      repository: env.GITHUB_REPOSITORY,
      pull: {
        number: pr.number,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        headRepo: pr.head.repo.full_name,
        createdAt: pr.created_at,
      },
      baseRef: pr.base.ref,
      trustedActorsFile: trustedListPath(env),
      isDependabot: pr.user.id === DEPENDABOT_USER_ID,
    });
    return refusal === "";
  } catch (error) {
    process.stdout.write(
      `::notice::No proof of an earlier review: ${typeof error === "object" && error !== null && "message" in error ? error.message : undefined}\n`,
    );
    return false;
  }
}
