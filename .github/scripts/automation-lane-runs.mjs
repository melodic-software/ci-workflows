const LANES_WORKFLOW = /\/run-automation-lanes\.ya?ml@/u;
const IMPLEMENT_LANE = "Work Implement";
const IMPLEMENT_JOB = "Implement Work Item";
const JOB_PAGE_SIZE = 100;

export function startsSeveralLanes(run) {
  return (run?.referenced_workflows ?? []).some((workflow) =>
    LANES_WORKFLOW.test(String(workflow?.path ?? "")),
  );
}

export function isImplementationActive(jobs) {
  const steps = jobs.map(({ name, ...job }) => ({ ...job, path: String(name).split(" / ") }));
  const lane = steps.filter(({ path }) => path.includes(IMPLEMENT_LANE));
  const implementation = lane.filter(({ path }) => path.includes(IMPLEMENT_JOB));
  return implementation.length > 0
    ? implementation.some(({ status }) => status !== "completed")
    : lane.some(({ conclusion }) => conclusion !== "skipped");
}

export async function hasActiveImplementation({ github, repo, run, core }) {
  try {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
      ...repo,
      run_id: run.id,
      per_page: JOB_PAGE_SIZE,
    });
    return isImplementationActive(jobs);
  } catch (error) {
    core?.info?.(
      `Could not list the jobs of run ${run.id}, so it counts as active work: ${error?.message || error}`,
    );
    return true;
  }
}
