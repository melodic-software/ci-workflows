// @ts-check
import { extractReviewStateFromZipBuffer } from "../../scripts/automation-pr-review-state.mjs";
import {
  matchesReferencedWorkflow,
  passFileName,
  reviewStateRefusal,
  SHARED_REVIEW,
} from "../_review-verdict/pass-file.mjs";
import { octokitGet, readCommitReview } from "../_review-verdict/review-result.mjs";
import constants from "./constants.cjs";
import { httpStatus } from "./http-status.cjs";

const { DEPENDABOT_ID, DEPENDABOT_REVIEW_TITLE, REVIEW_WORKFLOW_FILE } = constants;

/** @import { GitHubClient, PullRequest, RepositoryRef, ReviewRun } from "./types.ts" */
/** @typedef {{ github: GitHubClient, repo: RepositoryRef, pr: PullRequest }} Target */

/** @type {ReadonlySet<number | undefined>} */
const UNREADABLE = new Set([403, 404]);
/** @param {ReviewRun} run @param {{ repository: string, headSha: string, baseRef: string }} pull */
const isFinishedReview = (run, { repository, headSha, baseRef }) =>
  run.path === `.github/workflows/${REVIEW_WORKFLOW_FILE}` &&
  run.event === "workflow_run" &&
  run.display_title === DEPENDABOT_REVIEW_TITLE + headSha &&
  run.head_branch === baseRef &&
  run.head_repository?.full_name === repository &&
  run.actor?.id === DEPENDABOT_ID &&
  run.conclusion === "success" &&
  matchesReferencedWorkflow(run, SHARED_REVIEW);

/** @param {Target} target @returns {Promise<string>} */
async function findRefusal({ github, repo, pr }) {
  const { actions } = github.rest;
  const pull = {
    repository: `${repo.owner}/${repo.repo}`,
    prNumber: pr.number,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
  };
  const { isReadable, result } = await readCommitReview({
    get: octokitGet(github),
    repository: pull.repository,
    sha: pull.headSha,
  });
  if (!isReadable) return "its review status cannot be read";
  if (result && result.outcome !== "pass") {
    return `the newest review of this commit ended as ${result.outcome}`;
  }
  const runs = await github.paginate(actions.listWorkflowRuns, {
    ...repo,
    workflow_id: REVIEW_WORKFLOW_FILE,
    event: "workflow_run",
    actor: "dependabot[bot]",
    status: "success",
    created: `>=${pr.created_at}`,
    per_page: 100,
  });
  for (const run of runs.filter((one) => isFinishedReview(one, pull))) {
    const name = passFileName(pr.number, run);
    const files = await github.paginate(actions.listWorkflowRunArtifacts, {
      ...repo,
      run_id: run.id,
      name,
      per_page: 100,
    });
    const file = files.find((one) => one.name === name && !one.expired);
    if (!file) continue;
    const { data } = await actions.downloadArtifact({
      ...repo,
      artifact_id: file.id,
      archive_format: "zip",
    });
    return reviewStateRefusal(extractReviewStateFromZipBuffer(Buffer.from(data)), {
      ...pull,
      run,
      isDependabot: true,
    });
  }
  return "no review run that Dependabot started passed on this commit";
}

/** @param {Target} target */
export async function proveReview(target) {
  try {
    return await findRefusal(target);
  } catch (error) {
    if (UNREADABLE.has(httpStatus(error))) return "its review runs cannot be read";
    throw error;
  }
}
