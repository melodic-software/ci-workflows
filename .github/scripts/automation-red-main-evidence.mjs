import {
  extractFailingCheckNames,
  GITHUB_MAX_PAGE_SIZE,
  isFailedRunConclusion,
  MAIN_CHECK_EVENTS,
} from "#automation-core";
import { SHA_PATTERN } from "#automation-core/types";

const DEFAULT_WORKFLOW_FILE = "pr-require-checks.yml";
const DEFAULT_WORKFLOW_NAME = "PR Require Checks";
export const EVIDENCE = Object.freeze({ COMPLETE: "complete", UNKNOWN: "unknown" });

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function recoveryScope(env) {
  return {
    branch: String(env.BASE_BRANCH || "").trim() || "main",
    workflowName: String(env.WORKFLOW_NAME || "").trim() || DEFAULT_WORKFLOW_NAME,
    workflowId: Number(env.WORKFLOW_ID || 0),
  };
}

function matchesGate(run, { repo, branch, workflowName, workflowId }) {
  const source = run.head_repository?.full_name;
  return (
    run.name === workflowName &&
    run.head_branch === branch &&
    MAIN_CHECK_EVENTS.includes(run.event) &&
    (!source || source.toLowerCase() === `${repo.owner}/${repo.repo}`.toLowerCase()) &&
    (workflowId
      ? run.workflow_id === workflowId
      : workflowName !== DEFAULT_WORKFLOW_NAME ||
        run.path === `.github/workflows/${DEFAULT_WORKFLOW_FILE}`)
  );
}

async function workflowIdentifier({ github, repo, workflowName, workflowId }) {
  if (workflowId) return workflowId;
  if (workflowName === DEFAULT_WORKFLOW_NAME) return DEFAULT_WORKFLOW_FILE;
  const workflows = await github.paginate(github.rest.actions.listRepoWorkflows, {
    ...repo,
    per_page: GITHUB_MAX_PAGE_SIZE,
  });
  const matches = workflows.filter((workflow) => workflow.name === workflowName);
  return matches.length === 1 ? matches[0].id : null;
}

function completePage(data, items) {
  return (
    Array.isArray(items) &&
    (data.total_count === undefined
      ? items.length < GITHUB_MAX_PAGE_SIZE
      : items.length === data.total_count)
  );
}

function newestFirst(a, b) {
  return Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id;
}

function isDecisiveConclusion(conclusion) {
  return conclusion === "success" || isFailedRunConclusion(conclusion);
}

export async function newestGateRun(scope, status) {
  const runs = await gateRuns(scope, { status }, 1);
  return runs?.[0];
}

export async function newestDecisiveGateRun(scope) {
  const runs = await gateRuns(scope, { status: "completed" }, GITHUB_MAX_PAGE_SIZE, {
    allowPartialPage: true,
  });
  return runs?.find((run) => isDecisiveConclusion(run.conclusion)) ?? null;
}

export async function gateRuns(
  scope,
  filters,
  pageSize = GITHUB_MAX_PAGE_SIZE,
  { allowPartialPage = false } = {},
) {
  const { github, repo, branch } = scope;
  try {
    const workflowId = await workflowIdentifier(scope);
    if (!workflowId) return null;
    const pages = await Promise.all(
      MAIN_CHECK_EVENTS.map(async (event) => {
        const { data } = await github.rest.actions.listWorkflowRuns({
          ...repo,
          branch,
          event,
          workflow_id: workflowId,
          per_page: pageSize,
          ...filters,
        });
        const runs = data.workflow_runs;
        if (pageSize === 1 || allowPartialPage) {
          if (data.total_count > 0 && !runs.length) return null;
        } else if (!completePage(data, runs)) return null;
        if (
          runs.some(
            (run) =>
              !matchesGate(run, scope) ||
              run.event !== event ||
              !positiveId(run.id) ||
              !positiveId(run.run_attempt) ||
              !SHA_PATTERN.test(run.head_sha) ||
              !Number.isFinite(Date.parse(run.created_at)),
          )
        ) {
          return null;
        }
        return runs;
      }),
    );
    return pages.includes(null) ? null : pages.flat().sort(newestFirst);
  } catch {
    return null;
  }
}

async function exactRun({ github, repo }, runId, attempt) {
  const request = { ...repo, run_id: runId };
  try {
    const { data } = attempt
      ? await github.rest.actions.getWorkflowRunAttempt({ ...request, attempt_number: attempt })
      : await github.rest.actions.getWorkflowRun(request);
    return data;
  } catch {
    return null;
  }
}

function matchesRequestedRun(run, { runId, attempt, headSha }) {
  return (
    (!headSha || run.head_sha === headSha) &&
    (!runId || run.id === runId) &&
    (!attempt || run.run_attempt === attempt)
  );
}

function validTriggerIds({ workflowId }, { runId, attempt, headSha, automatic }) {
  const ids = [runId, attempt, workflowId];
  if (automatic) return Boolean(headSha) && ids.every(positiveId);
  if (!runId && (!headSha || attempt)) return false;
  return ids.every((id) => id === 0 || positiveId(id));
}

export async function findTrigger(scope, inputs) {
  const { runId, attempt, headSha } = inputs;
  if (headSha !== undefined && !SHA_PATTERN.test(headSha)) {
    return { refused: "head-sha is missing or invalid" };
  }
  if (!validTriggerIds(scope, inputs)) {
    return { refused: "unknown: invalid triggering run or attempt" };
  }
  let targetRun = runId ? await exactRun(scope, runId, attempt) : null;
  if (!targetRun) {
    if (!headSha) return { refused: "unknown: requested run unavailable" };
    const matches = await gateRuns(scope, { head_sha: headSha });
    targetRun = matches?.find((run) => matchesRequestedRun(run, inputs));
  }
  if (!targetRun) return { targetRun: null };
  if (
    !matchesGate(targetRun, scope) ||
    typeof targetRun.head_sha !== "string" ||
    !SHA_PATTERN.test(targetRun.head_sha) ||
    !matchesRequestedRun(targetRun, inputs) ||
    !positiveId(targetRun.run_attempt) ||
    !positiveId(targetRun.workflow_id)
  ) {
    return { refused: "unknown: triggering run identity mismatch" };
  }
  return { targetRun };
}

async function attemptChecks({ github, repo }, run) {
  try {
    const { data } = await github.rest.actions.listJobsForWorkflowRunAttempt({
      ...repo,
      run_id: run.id,
      attempt_number: run.run_attempt,
      per_page: GITHUB_MAX_PAGE_SIZE,
    });
    if (!completePage(data, data.jobs)) return null;
    if (
      data.jobs.some(
        (job) =>
          (job.run_id !== undefined && job.run_id !== run.id) ||
          (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt),
      )
    ) {
      return null;
    }
    return extractFailingCheckNames(
      data.jobs.map((job) => ({
        id: job.id,
        name: job.name || "",
        conclusion: job.conclusion || "",
        failedSteps: (job.steps || [])
          .filter((step) => step.conclusion === "failure")
          .map((step) => step.name)
          .filter(Boolean),
      })),
    );
  } catch {
    return null;
  }
}

export async function attemptEvidence(scope, run) {
  if (run?.conclusion !== "failure") return null;
  const failingChecks = await attemptChecks(scope, run);
  if (!failingChecks?.length) return null;
  const current = { attempt: run.run_attempt, conclusion: run.conclusion, failingChecks };
  if (run.run_attempt === 1) return { firstAttempt: current, latestAttempt: null, failingChecks };
  const first = await exactRun(scope, run.id, 1);
  if (
    !first ||
    !matchesGate(first, scope) ||
    first.id !== run.id ||
    first.run_attempt !== 1 ||
    first.head_sha !== run.head_sha ||
    first.event !== run.event ||
    !first.conclusion
  ) {
    return null;
  }
  const firstChecks = first.conclusion === "failure" ? await attemptChecks(scope, first) : [];
  if (!firstChecks) return null;
  return {
    firstAttempt: { attempt: 1, conclusion: first.conclusion, failingChecks: firstChecks },
    latestAttempt: current,
    failingChecks,
  };
}
