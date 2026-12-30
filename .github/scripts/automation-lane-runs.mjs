const LANES_WORKFLOW = /\/run-automation-lanes\.ya?ml@/u;
const IMPLEMENT_LANE = "Work Implement";
const IMPLEMENT_JOB = "Implement Work Item";
const LAST_JOB = "Publish Work";
const JOB_PAGE_SIZE = 100;

export function startsSeveralLanes(run) {
  return (run?.referenced_workflows ?? []).some((workflow) =>
    LANES_WORKFLOW.test(String(workflow?.path ?? "")),
  );
}

function isImplementationFinished(jobs) {
  return jobs.some(({ name, status, conclusion }) => {
    const names = String(name).split(" / ");
    const isLast = names.at(-1) === LAST_JOB && names.at(-2) === IMPLEMENT_JOB;
    const isLeftOut = [IMPLEMENT_LANE, IMPLEMENT_JOB].includes(names.at(-1));
    return (isLast && status === "completed") || (isLeftOut && conclusion === "skipped");
  });
}

export async function hasActiveImplementation({ github, repo, run, core }) {
  try {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
      ...repo,
      run_id: run.id,
      per_page: JOB_PAGE_SIZE,
    });
    return !isImplementationFinished(jobs);
  } catch (error) {
    core?.info?.(
      `Could not list the jobs of run ${run.id}, so it counts as active work: ${error?.message || error}`,
    );
    return true;
  }
}
