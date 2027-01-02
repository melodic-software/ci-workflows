"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { MEMBER, readyIssue, runStep } = require("./automation-work-fixtures.cjs");
const { LANES_BOT, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const SERVER_URL = "https://github.com";
const REPO = { owner: "acme", repo: "demo" };
const REPO_URL = `${SERVER_URL}/acme/demo`;
const PAGE_SIZE = 100;

const readJobs = (file) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8")).jobs;

function readClaimStep(job, contexts) {
  const step = job.steps.find(({ uses }) => uses === "$/.github/actions/request-issue-claim");
  const read = (text = "") => evaluateTemplate(text, contexts);
  return {
    name: `Caller / ${read(job.name)}`,
    group: read(job.concurrency.group),
    ISSUE_NUMBER: read(step.with["issue-number"]),
    OWN_BRANCH: read(step.with["own-branch"]),
  };
}

const AD_HOC = {
  file: "ad-hoc-agent.yml",
  agentJob: "run-ad-hoc-agent",
  publishJob: "publish-ad-hoc-result",
  readClaim: (needs) => {
    const caller = readJobs("ad-hoc-agent.yml")["request-issue-claim"];
    const [, file] = /workflows\/(.+)$/u.exec(caller.uses);
    const inputs = Object.fromEntries(
      Object.entries(caller.with).map(([name, text]) => [name, evaluateTemplate(text, { needs })]),
    );
    return readClaimStep(readJobs(file)["request-issue-claim"], { inputs });
  },
  needs: (issue, runId) => ({
    "resolve-ad-hoc": {
      result: "success",
      outputs: {
        "should-run": "true",
        "closes-issue": issue,
        "target-branch": `automation/ad-hoc-custom-${runId}`,
      },
    },
    "stage-context-repos": { result: "skipped", outputs: {} },
  }),
};
const IMPLEMENT = {
  file: "implement-work-item.yml",
  agentJob: "implement-issue",
  publishJob: "publish-work",
  readClaim: (needs) =>
    readClaimStep(readJobs("implement-work-item.yml")["request-issue-claim"], { needs }),
  needs: (issue) => ({
    "select-work-slot": { result: "success", outputs: { "selected-issue": issue } },
  }),
};
const ROUTES = [AD_HOC, IMPLEMENT];

function createGithub() {
  const state = { runs: [], pulls: [], branches: {} };
  const pageOf = (entries, { page, per_page: size }) =>
    entries.slice((page - 1) * size, page * size);
  const github = {
    graphql: async (query, { number }) => {
      if (query.includes("closingIssuesReferences")) {
        const nodes = state.pulls.map((pull) => ({
          number: pull.number,
          closingIssuesReferences: {
            totalCount: pull.closes.length,
            nodes: pull.closes.map((closed) => ({
              number: closed,
              repository: { nameWithOwner: "acme/demo" },
            })),
          },
        }));
        return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } };
      }
      return { repository: { issue: { linkedBranches: { nodes: state.branches[number] ?? [] } } } };
    },
    rest: {
      pulls: {
        list: async () => ({
          data: state.pulls.map(({ number, headRef }) => ({
            number,
            head: { ref: headRef, repo: { full_name: "acme/demo" } },
            user: { login: LANES_BOT.login, type: LANES_BOT.__typename },
          })),
        }),
      },
      actions: {
        listWorkflowRunsForRepo: async ({ status, ...request }) => ({
          data: {
            workflow_runs: pageOf(
              state.runs.filter((run) => run.status === status),
              request,
            ),
          },
        }),
        listJobsForWorkflowRun: async ({ run_id: runId, filter, ...request }) => {
          assert.equal(filter, "all");
          return {
            data: { jobs: pageOf(state.runs.find(({ id }) => id === runId).jobs, request) },
          };
        },
      },
    },
  };
  return { state, github };
}

function createRepository() {
  const { state, github } = createGithub();
  const queues = new Map();

  async function inGroup(group, work) {
    const turn = (queues.get(group) ?? Promise.resolve()).then(work);
    queues.set(group, turn);
    return turn;
  }

  async function claim(run, job, env) {
    const { requestIssueClaim } = await import("./automation-request-issue-claim.mjs");
    const outputs = {};
    let isFailed = false;
    await requestIssueClaim({
      github,
      context: { repo: REPO, runId: run.id, serverUrl: SERVER_URL },
      core: {
        setOutput: (name, value) => {
          outputs[name] = value;
        },
        setFailed: () => {
          isFailed = true;
        },
      },
      env,
    });
    job.status = "completed";
    job.conclusion = isFailed ? "failure" : "success";
    return { result: job.conclusion, outputs };
  }

  function findRun(route, runId) {
    const known = state.runs.find(({ id }) => id === runId);
    if (known) return known;
    const workflow = `melodic-software/ci-workflows/.github/workflows/${route.file}@v1`;
    const run = { id: runId, jobs: [], referenced_workflows: [{ path: workflow }] };
    state.runs.push(run);
    return run;
  }

  async function runClaimJob(route, { run, attempt, needs }) {
    const { name, group, ...env } = route.readClaim(needs);
    const job = { name, run_attempt: attempt, status: "queued", conclusion: null };
    run.jobs.push(job);
    return inGroup(group, async () => {
      job.status = "in_progress";
      return claim(run, job, { STANDARDS_DIR, ...env });
    });
  }

  async function start(route, { issue, runId, attempt = 1 }) {
    const jobs = readJobs(route.file);
    const needs = route.needs(issue, runId);
    const run = findRun(route, runId);
    run.status = "in_progress";
    const isRequested = evaluate(jobs["request-issue-claim"].if, { needs });
    needs["request-issue-claim"] = isRequested
      ? await runClaimJob(route, { run, attempt, needs })
      : { result: "skipped", outputs: {} };
    const { result, outputs } = needs["request-issue-claim"];
    const agentJob = jobs[route.agentJob];
    assert.ok(agentJob.needs.includes("request-issue-claim"));
    const isStopped = result === "failure" && !agentJob.if.includes("always()");
    const runsAgent = !isStopped && evaluate(agentJob.if, { needs });
    assert.equal(evaluate(jobs[route.publishJob].if, { needs }), runsAgent);
    if (!runsAgent) end(runId);
    return { runsAgent, refusal: outputs.refusal ?? "", needs };
  }

  function end(runId) {
    state.runs.find(({ id }) => id === runId).status = "completed";
  }

  return { state, start, end };
}

const routePairs = ROUTES.flatMap((first) => ROUTES.map((second) => [first, second]));

for (const [first, second] of routePairs) {
  const names = `${first.file} and ${second.file}`;

  test(`of two starts at the same moment, one runs and the other names it: ${names}`, async () => {
    const { start } = createRepository();
    const starts = await Promise.all([
      start(first, { issue: "7", runId: 101 }),
      start(second, { issue: "7", runId: 102 }),
    ]);
    assert.deepEqual(
      starts.map(({ runsAgent }) => runsAgent),
      [true, false],
    );
    assert.match(starts[1].refusal, new RegExp(`${REPO_URL}/actions/runs/101 .*#7\\. Fix: `, "u"));
  });

  test(`a later start is refused while the first run works: ${names}`, async () => {
    const { start } = createRepository();
    assert.equal((await start(first, { issue: "7", runId: 101 })).runsAgent, true);
    const later = await start(second, { issue: "7", runId: 102 });
    assert.equal(later.runsAgent, false);
    assert.match(later.refusal, /^issue-already-claimed: the run .*\/runs\/101 already works/u);
    assert.equal((await start(second, { issue: "8", runId: 103 })).runsAgent, true);
  });

  test(`a run that ended without a pull request frees its issue: ${names}`, async () => {
    const { start, end } = createRepository();
    await start(first, { issue: "7", runId: 101 });
    end(101);
    assert.equal((await start(second, { issue: "7", runId: 102 })).runsAgent, true);
  });

  test(`both agent jobs share one group for an issue: ${names}`, () => {
    const groups = [first, second].map((route, index) =>
      evaluateTemplate(readJobs(route.file)[route.agentJob].concurrency.group, {
        needs: route.needs("7", 101 + index),
        github: { run_id: 101 + index },
      }),
    );
    assert.equal(groups[0], groups[1]);
  });
}

for (const route of ROUTES) {
  test(`an open pull request holds its issue and a closed one frees it: ${route.file}`, async () => {
    const { state, start } = createRepository();
    state.pulls.push({ number: 40, headRef: "topic", closes: [7] });
    const refused = await start(route, { issue: "7", runId: 101 });
    assert.equal(refused.runsAgent, false);
    assert.ok(refused.refusal.includes(`the open pull request ${REPO_URL}/pull/40 `));
    state.pulls.length = 0;
    state.branches[7] = [
      { ref: { name: "topic", open: { totalCount: 0 }, all: { totalCount: 1 } } },
    ];
    assert.equal((await start(route, { issue: "7", runId: 102 })).runsAgent, true);
  });

  test(`a linked branch holds its issue until it is deleted: ${route.file}`, async () => {
    const { state, start } = createRepository();
    state.branches[7] = [
      { ref: { name: "7-topic", open: { totalCount: 0 }, all: { totalCount: 0 } } },
    ];
    const refused = await start(route, { issue: "7", runId: 101 });
    assert.equal(refused.runsAgent, false);
    assert.match(refused.refusal, /the linked branch 7-topic already works on #7/u);
    state.branches[7] = [{ ref: null }];
    assert.equal((await start(route, { issue: "7", runId: 102 })).runsAgent, true);
  });

  test(`a rerun is no second agent, but it is refused once another run has the issue: ${route.file}`, async () => {
    const { start, end } = createRepository();
    await start(route, { issue: "7", runId: 101 });
    end(101);
    assert.equal((await start(route, { issue: "7", runId: 101, attempt: 2 })).runsAgent, true);
    end(101);
    await start(route, { issue: "7", runId: 102 });
    const third = await start(route, { issue: "7", runId: 101, attempt: 3 });
    assert.equal(third.runsAgent, false);
    assert.match(third.refusal, /\/runs\/102 /u);
  });

  test(`a refused start holds nothing: ${route.file}`, async () => {
    const { state, start, end } = createRepository();
    await start(route, { issue: "7", runId: 101 });
    await start(route, { issue: "7", runId: 102 });
    state.runs[1].status = "in_progress";
    end(101);
    assert.equal((await start(route, { issue: "7", runId: 103 })).runsAgent, true);
  });
}

test("a rerun of an ad hoc run continues its own pull request, and another run does not", async () => {
  const { state, start, end } = createRepository();
  await start(AD_HOC, { issue: "7", runId: 101 });
  end(101);
  state.pulls.push({ number: 40, headRef: "automation/ad-hoc-custom-101", closes: [7] });
  assert.equal((await start(AD_HOC, { issue: "7", runId: 101, attempt: 2 })).runsAgent, true);
  end(101);
  const other = await start(AD_HOC, { issue: "7", runId: 102 });
  assert.match(other.refusal, /\/pull\/40 /u);
});

test("ad hoc runs without an issue start side by side and claim nothing", async () => {
  const { state, start } = createRepository();
  state.pulls.push({ number: 40, headRef: "topic", closes: [7] });
  const starts = await Promise.all([
    start(AD_HOC, { issue: "", runId: 101 }),
    start(AD_HOC, { issue: "", runId: 102 }),
  ]);
  for (const { runsAgent, needs } of starts) {
    assert.equal(runsAgent, true);
    assert.equal(needs["request-issue-claim"].result, "skipped");
    assert.equal(evaluate(readJobs(AD_HOC.file)["publish-ad-hoc-result"].if, { needs }), true);
  }
  const { group } = readJobs(AD_HOC.file)["run-ad-hoc-agent"].concurrency;
  const groups = starts.map(({ needs }, index) =>
    evaluateTemplate(group, { needs, github: { run_id: 101 + index } }),
  );
  assert.notEqual(groups[0], groups[1]);
});

test("a run is found behind a full page of other runs and in every state before its end", async () => {
  for (const status of ["in_progress", "queued", "pending", "waiting", "requested"]) {
    const { state, start } = createRepository();
    const others = Array.from({ length: PAGE_SIZE }, (_, index) => ({
      id: 1000 + index,
      status,
      jobs: [],
      referenced_workflows: [],
    }));
    state.runs.push(...others);
    await start(AD_HOC, { issue: "7", runId: 101 });
    state.runs.at(-1).status = status;
    assert.equal((await start(AD_HOC, { issue: "7", runId: 102 })).runsAgent, false, status);
  }
});

const orderedIssue = () => readyIssue({ author: MEMBER, authorAssociation: "MEMBER" });
const queue = (options, env) =>
  runStep("automation-work-queue.mjs", "fetchCandidateQueue", orderedIssue(), options, env);
const TOPIC = { ref: { name: "7-topic", open: { totalCount: 0 }, all: { totalCount: 0 } } };
const PULL = {
  number: 40,
  body: "Closes #7",
  head: { ref: "topic", repo: { full_name: "acme/demo" } },
  user: { login: LANES_BOT.login, type: LANES_BOT.__typename },
};

for (const [name, options, holder] of [
  ["an open pull request", { pulls: [PULL] }, /pull\/40 /u],
  ["an active run", { builds: [7] }, /actions\/runs\/107 /u],
  ["a linked branch", { branches: [TOPIC] }, /linked branch 7-topic /u],
]) {
  test(`run:implement is refused by name, and the queue passes the issue over, for ${name}`, async () => {
    const byLabel = { EXPLICIT_ISSUE: "7", IS_MANUAL_DISPATCH: "false" };
    for (const env of [byLabel, { ...byLabel, IS_MANUAL_DISPATCH: "true" }]) {
      const run = await queue(options, env);
      assert.match(run.outputs["stopped-orders"], holder);
      assert.deepEqual(run.claimedIssues, ["7"]);
      const needs = { "select-work-slot": { outputs: run.outputs } };
      assert.equal(evaluate(readJobs(IMPLEMENT.file)["report-stopped-orders"].if, { needs }), true);
    }
    const sweep = await queue(options, {});
    assert.equal(sweep.outputs["stopped-orders"], "");
    assert.deepEqual(sweep.claimedIssues, ["7"]);
  });
}

test("run:implement of a free issue is not refused", async () => {
  const run = await queue({}, { EXPLICIT_ISSUE: "7" });
  assert.equal(run.outputs["stopped-orders"], "");
  assert.deepEqual(run.claimedIssues, []);
});
