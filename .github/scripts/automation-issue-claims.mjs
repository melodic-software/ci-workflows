const PAGE_SIZE = 100;
const ACTIVE_RUN_STATUSES = ["in_progress", "queued", "pending", "waiting", "requested"];
const AGENT_WORKFLOW = /\/\.github\/workflows\/(?:ad-hoc-agent|implement-work-item)\.yml(?:@|$)/u;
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

async function readAllPages(readPage, retry) {
  const entries = [];
  for (let page = 1; ; page += 1) {
    const batch = await retry(() => readPage(page));
    entries.push(...batch);
    if (batch.length < PAGE_SIZE) return entries;
  }
}

async function listActiveAgentRuns(github, repo, retry) {
  const runs = new Map();
  for (const status of ACTIVE_RUN_STATUSES) {
    const listed = await readAllPages(async (page) => {
      const request = { ...repo, status, per_page: PAGE_SIZE, page };
      return (await github.rest.actions.listWorkflowRunsForRepo(request)).data.workflow_runs;
    }, retry);
    for (const run of listed) {
      if (run.referenced_workflows?.some(({ path }) => AGENT_WORKFLOW.test(path))) {
        runs.set(run.id, run);
      }
    }
  }
  return [...runs.keys()];
}

function findClaimedIssue(jobs) {
  const claims = jobs
    .filter(({ name }) => CLAIM_JOB.test(name))
    .sort((left, right) => right.run_attempt - left.run_attempt);
  const [latest] = claims;
  const isHeld = latest?.conclusion === "success" || latest?.status === "in_progress";
  return isHeld ? Number(CLAIM_JOB.exec(latest.name)[1]) : undefined;
}

export async function listClaimingRuns({ github, context, retry }) {
  const claimingRuns = [];
  for (const runId of await listActiveAgentRuns(github, context.repo, retry)) {
    if (runId === context.runId) continue;
    const jobs = await readAllPages(async (page) => {
      const request = { ...context.repo, run_id: runId, filter: "all", per_page: PAGE_SIZE, page };
      return (await github.rest.actions.listJobsForWorkflowRun(request)).data.jobs;
    }, retry);
    const issueNumber = findClaimedIssue(jobs);
    if (issueNumber !== undefined) claimingRuns.push({ issueNumber, runId });
  }
  return claimingRuns;
}

const isStillWorkedOn = (ref) => ref && (ref.open.totalCount > 0 || ref.all.totalCount === 0);

export async function listLinkedBranches({ github, context, issueNumber, retry }) {
  const variables = { ...context.repo, number: issueNumber };
  const data = await retry(() => github.graphql(LINKED_BRANCHES_QUERY, variables));
  return (data.repository.issue?.linkedBranches.nodes ?? [])
    .filter(({ ref }) => isStillWorkedOn(ref))
    .map(({ ref }) => ({ issueNumber, name: ref.name }));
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
