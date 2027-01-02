const PAGE_SIZE = 100;
const RUN_WINDOW_MS = 24 * 60 * 60 * 1000;
const AGENT_WORKFLOW = /\/\.github\/workflows\/(ad-hoc-agent|implement-work-item)\.yml(?:@|$)/u;
const CLAIM_JOB = /(?:^| \/ )Request Issue Claim #([1-9]\d*)$/u;

const LINKED_BRANCHES_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      linkedBranches(first: 100) {
        nodes {
          ref {
            name
            open: associatedPullRequests(first: 1, states: [OPEN]) { totalCount }
            all: associatedPullRequests(first: 1) { totalCount }
          }
        }
      }
    }
  }
}`;

async function readAllPages(readPage, retry, isLast = () => false) {
  const entries = [];
  for (let page = 1; ; page += 1) {
    const batch = await retry(() => readPage(page));
    entries.push(...batch);
    if (batch.length < PAGE_SIZE || isLast(batch)) return entries;
  }
}

async function listActiveRuns({ github, context, retry, nowMs }) {
  const listRuns = (filter) => async (page) => {
    const request = { ...context.repo, ...filter, per_page: PAGE_SIZE, page };
    return (await github.rest.actions.listWorkflowRunsForRepo(request)).data.workflow_runs;
  };
  const isBeforeWindow = (batch) => Date.parse(batch.at(-1).created_at) < nowMs - RUN_WINDOW_MS;
  const recentRuns = await readAllPages(listRuns({}), retry, isBeforeWindow);
  const rerunsOfOldRuns = await readAllPages(listRuns({ status: "in_progress" }), retry);
  const runs = new Map([...rerunsOfOldRuns, ...recentRuns].map((run) => [run.id, run]));
  return [...runs.values()].filter(
    ({ id, status }) => status !== "completed" && id !== context.runId,
  );
}

function mayNotRead({ status, message, response }) {
  const headers = response?.headers ?? {};
  const isRateLimited =
    headers["x-ratelimit-remaining"] === "0" ||
    headers["retry-after"] !== undefined ||
    /rate limit/iu.test(message);
  return status === 403 && !isRateLimited;
}

function findClaimedIssue(jobs) {
  const claims = jobs.filter(({ name }) => CLAIM_JOB.test(name));
  const latestAttempt = Math.max(...claims.map((job) => job.run_attempt));
  const held = claims.find(
    (job) =>
      job.run_attempt === latestAttempt &&
      (job.conclusion === "success" || job.status === "in_progress"),
  );
  return held && Number(CLAIM_JOB.exec(held.name)[1]);
}

export const isClaiming = ({ issueNumber }) => issueNumber !== undefined;

export async function listActiveAgentRuns({ github, context, core, retry, nowMs = Date.now() }) {
  let runs;
  try {
    runs = await listActiveRuns({ github, context, retry, nowMs });
  } catch (error) {
    if (!mayNotRead(error)) throw error;
    core?.info?.(
      "This token may not read workflow runs, so active runs are not checked. One agent for each issue: the agents of an issue take turns, and each checks the open pull requests and linked branches before it starts.",
    );
    return [];
  }
  const agentRuns = [];
  for (const { id: runId, referenced_workflows: called } of runs) {
    const names = (called ?? []).map(({ path }) => AGENT_WORKFLOW.exec(path)?.[1]).filter(Boolean);
    if (names.length === 0) continue;
    const jobs = await readAllPages(async (page) => {
      const request = { ...context.repo, run_id: runId, filter: "all", per_page: PAGE_SIZE, page };
      return (await github.rest.actions.listJobsForWorkflowRun(request)).data.jobs;
    }, retry);
    const isWorkQueueRun = names.includes("implement-work-item");
    agentRuns.push({ runId, isWorkQueueRun, issueNumber: findClaimedIssue(jobs) });
  }
  return agentRuns;
}

const isStillWorkedOn = (ref) => ref && (ref.open.totalCount > 0 || ref.all.totalCount === 0);

export async function listLinkedBranches({ github, context, issueNumber, retry }) {
  const variables = { ...context.repo, number: issueNumber };
  const data = await retry(() => github.graphql(LINKED_BRANCHES_QUERY, variables));
  return (data.repository.issue?.linkedBranches.nodes ?? [])
    .filter(({ ref }) => isStillWorkedOn(ref))
    .map(({ ref }) => ({
      issueNumber,
      name: ref.name,
      hasOpenPullRequest: ref.open.totalCount > 0,
    }));
}

export function describeClaim(holder, issueNumber, { serverUrl, repo }) {
  const url = `${serverUrl}/${repo.owner}/${repo.repo}`;
  const { what, fix } = {
    "pull-request": () => ({
      what: `the open pull request ${url}/pull/${holder.number}`,
      fix: "continue in that pull request, or close it and start again",
    }),
    run: () => ({
      what: `the run ${url}/actions/runs/${holder.runId}`,
      fix: "wait for its result, or cancel it and start again",
    }),
    branch: () => ({
      what: `the linked branch ${holder.name}`,
      fix: 'continue on that branch, or remove it from "Development" on the issue and start again',
    }),
  }[holder.kind]();
  return `issue-already-claimed: ${what} already works on #${issueNumber}. Fix: ${fix}.`;
}
