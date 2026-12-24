import { extractReviewStateFromZipBuffer } from "../../scripts/automation-pr-review-state.mjs";
import { passFileName, reviewStateRefusal } from "../_review-verdict/pass-file.mjs";
import gate from "./gate.cjs";

const { DEPENDABOT_ID, DEPENDABOT_REVIEW_TITLE, REVIEW_WORKFLOW_FILE } = gate;
const SHARED_REVIEW =
  "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";
const UNREADABLE = new Set([403, 404]);
const isFinishedReview = (run, { repository, headSha, baseRef }) =>
  run.path === `.github/workflows/${REVIEW_WORKFLOW_FILE}` &&
  run.event === "workflow_run" &&
  run.display_title === DEPENDABOT_REVIEW_TITLE + headSha &&
  run.head_branch === baseRef &&
  run.head_repository?.full_name === repository &&
  run.actor?.id === DEPENDABOT_ID &&
  run.conclusion === "success" &&
  Boolean(run.referenced_workflows?.some(({ path }) => path === SHARED_REVIEW));

async function findRefusal({ github, repo, pr }) {
  const { actions } = github.rest;
  const pull = {
    repository: `${repo.owner}/${repo.repo}`,
    prNumber: pr.number,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
  };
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

export async function proveReview(target) {
  try {
    return await findRefusal(target);
  } catch (error) {
    if (UNREADABLE.has(error.status)) return "its review runs cannot be read";
    throw error;
  }
}
