import { extractReviewStateFromZipBuffer } from "../../scripts/automation-pr-review-state.mjs";
import gate from "./gate.cjs";

const { DEPENDABOT_ID, DEPENDABOT_REVIEW_TITLE, REVIEW_WORKFLOW_FILE } = gate;
const SHARED_REVIEW =
  "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";
const UNREADABLE = new Set([403, 404]);
const REVIEWERS = new Set(["primary", "fallback", "subscription", "api-key"]);

const passFileName = (prNumber, run) =>
  `automation-review-state-${prNumber}-${run.id}-${run.run_attempt}`;

function stageRefusal(name, stage) {
  if (stage?.verdict !== "pass") {
    return `the ${name} verdict is '${String(stage?.verdict ?? "missing")}'`;
  }
  if (stage.findings_count !== 0) return `the ${name} has findings`;
  const partitions = Array.isArray(stage.partitions) ? stage.partitions : [];
  const reviewed =
    stage.provenance === "" &&
    partitions.length > 0 &&
    partitions.every(({ provenance }) => REVIEWERS.has(provenance));
  return reviewed ? "" : `the ${name} pass did not come from a reviewer of this run`;
}

function passFileRefusal(state, { repository, run, prNumber, headSha, baseRef }) {
  for (const [field, expected] of [
    ["repository", repository],
    ["pr_number", prNumber],
    ["run_id", run.id],
    ["run_attempt", run.run_attempt],
    ["head_sha", headSha],
    ["base_ref", baseRef],
  ]) {
    if (state[field] !== expected) return `its review file names another ${field}`;
  }
  return (
    stageRefusal("code review", state.code_review) ||
    stageRefusal("security review", state.security_review)
  );
}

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
    return passFileRefusal(extractReviewStateFromZipBuffer(Buffer.from(data)), { ...pull, run });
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
