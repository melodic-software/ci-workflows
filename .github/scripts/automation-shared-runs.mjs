const SHARED_WORKFLOW = /\/run-automations\.ya?ml@/u;
const IMPLEMENT_AUTOMATION = "Work Implement";
const IMPLEMENT_JOB = "Implement Work Item";
const LAST_JOB = "Publish Work";
const JOB_PAGE_SIZE = 100;

export function isSharedRun(run) {
  return (run?.referenced_workflows ?? []).some((workflow) =>
    SHARED_WORKFLOW.test(String(workflow?.path ?? "")),
  );
}

function isImplementationFinished(jobs) {
  return jobs.some(({ name, status }) => {
    const names = String(name).split(" / ");
    const isLast = names.at(-1) === LAST_JOB && names.at(-2) === IMPLEMENT_JOB;
    const isNotStarted = [IMPLEMENT_AUTOMATION, IMPLEMENT_JOB].includes(names.at(-1));
    return status === "completed" && (isLast || isNotStarted);
  });
}

export async function hasActiveImplementation({ github, repo, run, core, retry }) {
  try {
    const jobs = await retry(() =>
      github.paginate(github.rest.actions.listJobsForWorkflowRun, {
        ...repo,
        run_id: run.id,
        per_page: JOB_PAGE_SIZE,
      }),
    );
    return !isImplementationFinished(jobs);
  } catch (error) {
    core?.info?.(
      `Could not list the jobs of run ${run.id}, so it counts as active work: ${error?.message || error}`,
    );
    return true;
  }
}
