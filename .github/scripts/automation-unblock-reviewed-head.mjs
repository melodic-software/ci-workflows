import { readFileSync } from "node:fs";

const { context: REVIEW_STATUS } = JSON.parse(
  readFileSync(new URL("../actions/resolve-review-status/policy.json", import.meta.url), "utf8"),
);
const STATUS_WRITER_LOGIN = "melodic-automation-lanes[bot]";
const RUN_ID_RE = /^[1-9][0-9]*$/u;

export async function findReviewDoubt({ github, core, owner, repo, runId, headSha }) {
  let statuses;
  try {
    statuses = await github.paginate(github.rest.repos.listCommitStatusesForRef, {
      owner,
      repo,
      ref: headSha,
      per_page: 100,
    });
  } catch (error) {
    if (error?.status !== 403) throw error;
    core.warning(
      `Could not read the review status of ${headSha}: ${error.message}. Fix: grant 'statuses: read' to the unblock workflow.`,
    );
    return "review-status-unreadable";
  }
  const newest = statuses.find(
    ({ context, creator }) =>
      context === REVIEW_STATUS && creator?.type === "Bot" && creator.login === STATUS_WRITER_LOGIN,
  );
  const isOfThisRun =
    RUN_ID_RE.test(runId) &&
    newest?.target_url?.endsWith(`/${owner}/${repo}/actions/runs/${runId}`);
  return isOfThisRun ? "" : "head-not-reviewed-by-this-run";
}
