"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { before, test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { MEMBER, readyIssue, runStep } = require("./automation-work-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LANES_BOT, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const SERVER_URL = "https://github.com";
const REPO = { owner: "acme", repo: "demo" };
const REPO_URL = `${SERVER_URL}/acme/demo`;
const PAGE_SIZE = 100;
const HOUR = 3600;
const NOT_ALLOWED = Object.assign(new Error("Resource not accessible by integration"), {
  status: 403,
});
const RATE_LIMITED = Object.assign(new Error("API rate limit exceeded"), {
  status: 403,
  response: { headers: { "x-ratelimit-remaining": "0", "retry-after": "3600" } },
});
const NOT_FOUND = Object.assign(new Error("Not Found"), { status: 404 });

const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
const readJobs = (file) => readYaml(`workflows/${file}`).jobs;
const CHECK_CLAIM = path.join(__dirname, "../actions/check-issue-claim/check.sh");
const STAGE_JOBS = readJobs("_partitioned-agent-stage.yml");
const AGENT_STEPS = readJobs("_execute-agent.yml")["run-agent"].steps;
const CHECK_STEP = AGENT_STEPS.find(({ id }) => id === "claim");
let resolveOptions;
before(async () => {
  const { resolveWorkflowOptions } = await import("#actions/resolve-workflow-options/resolve.ts");
  const { outputs } = readYaml("actions/resolve-workflow-options/action.yml");
  resolveOptions = (given) =>
    Object.fromEntries(
      Object.entries(resolveWorkflowOptions(given)).filter(([name]) => name in outputs),
    );
});

const AD_HOC = {
  file: "ad-hoc-agent.yml",
  agentJob: "run-ad-hoc-agent",
  publishJob: "publish-ad-hoc-result",
  claimJob: (needs) => {
    const caller = readJobs("ad-hoc-agent.yml")["request-issue-claim"];
    assert.equal(caller.uses, "$/.github/workflows/_request-issue-claim.yml");
    const inputs = Object.fromEntries(
      Object.entries(caller.with).map(([name, text]) => [name, evaluateTemplate(text, { needs })]),
    );
    return {
      definition: readJobs("_request-issue-claim.yml")["request-issue-claim"],
      contexts: { inputs },
    };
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
  claimJob: (needs) => ({
    definition: readJobs("implement-work-item.yml")["request-issue-claim"],
    contexts: { needs },
  }),
  needs: (issue) => ({
    "select-work-slot": { result: "success", outputs: { "selected-issue": issue } },
  }),
};
const ROUTES = [AD_HOC, IMPLEMENT];

function createGithub(state, mayReadRuns) {
  const pageOf = (entries, { page, per_page: size }) =>
    entries.slice((page - 1) * size, page * size);
  return {
    graphql: async (query, { number }) => {
      if (query.includes("closingIssuesReferences")) {
        const nodes = state.pulls.map((pull) => ({
          number: pull.number,
          closingIssuesReferences: {
            totalCount: pull.closes.length + (pull.unreadable ?? 0),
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
        listWorkflowRunsForRepo: async ({ status, ...request }) => {
          if (state.runsError) throw state.runsError;
          if (!mayReadRuns) throw NOT_ALLOWED;
          state.runPages.push(status ?? "all");
          const runs = state.runs.filter((run) => !status || run.status === status);
          return { data: { workflow_runs: pageOf(runs, request) } };
        },
        listJobsForWorkflowRun: async ({ run_id: runId, filter, ...request }) => {
          assert.equal(filter, "all");
          return {
            data: { jobs: pageOf(state.runs.find(({ id }) => id === runId).jobs, request) },
          };
        },
      },
    },
  };
}

function checkClaim({ issueClaim, hasTurn }, { attempt, now }) {
  const output = path.join(makeTemporaryDirectory("check-claim-"), "output");
  fs.writeFileSync(output, "");
  const [checkedAttempt, checkedAt] = issueClaim.split("@");
  const waited = now - Number(checkedAt);
  const { status, stderr } = spawnSync("bash", [CHECK_CLAIM], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      GITHUB_RUN_ATTEMPT: String(attempt),
      HAS_TURN: hasTurn,
      ISSUE_CLAIM: `${checkedAttempt}@${Math.floor(Date.now() / 1000) - waited}`,
    },
    encoding: "utf8",
  });
  assert.equal(stderr, "");
  const refusal = /^refusal=(.+)$/mu.exec(fs.readFileSync(output, "utf8"))?.[1] ?? "";
  assert.equal(status === 0, refusal === "");
  return { result: status === 0 ? "success" : "failure", outputs: { refusal } };
}

function createRepository({ unreadableFor = [] } = {}) {
  const state = {
    runs: [],
    pulls: [],
    branches: {},
    runPages: [],
    now: 0,
    agents: 0,
    mostAgents: 0,
  };
  const queues = new Map();

  async function inGroup(group, work) {
    const turn = (queues.get(group) ?? Promise.resolve()).then(work);
    queues.set(group, turn);
    return turn;
  }

  async function check(route, run, env) {
    const { requestIssueClaim } = await import("./automation-request-issue-claim.mjs");
    const outputs = {};
    let isFailed = false;
    await requestIssueClaim({
      github: createGithub(state, !unreadableFor.includes(route)),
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
    return { result: isFailed ? "failure" : "success", outputs };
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
    const { definition, contexts } = route.claimJob(needs);
    const read = (text = "") => evaluateTemplate(text, contexts);
    const job = {
      name: `Caller / ${read(definition.name)}`,
      run_attempt: attempt,
      status: "queued",
      conclusion: null,
    };
    run.jobs.push(job);
    return inGroup(read(definition.concurrency.group), async () => {
      job.status = "in_progress";
      const claim = `${attempt}@${state.now}`;
      const { id, with: inputs } = definition.steps.find(
        ({ uses }) => uses === "$/.github/actions/request-issue-claim",
      );
      const { result, outputs } = await check(route, run, {
        STANDARDS_DIR,
        ISSUE_NUMBER: read(inputs["issue-number"]),
        OWN_BRANCH: read(inputs["own-branch"]),
      });
      job.status = "completed";
      job.conclusion = result;
      const steps = { [id]: { outputs: { ...outputs, claim } } };
      const jobOutputs = Object.entries(definition.outputs).map(([name, text]) => [
        name,
        evaluateTemplate(text, { steps }),
      ]);
      return { result, outputs: { ...outputs, ...Object.fromEntries(jobOutputs) } };
    });
  }

  function runUnit(optionsJson, clock) {
    const options = resolveOptions({ optionsJson });
    const steps = { opts: { outputs: options } };
    const claim = CHECK_STEP.with["issue-claim"];
    if (!evaluate(CHECK_STEP.if, { steps })) return { result: "success", outputs: {} };
    const { result, outputs } = checkClaim(
      {
        issueClaim: evaluateTemplate(claim, { steps }),
        hasTurn: evaluateTemplate(CHECK_STEP.with["has-turn"], { steps }),
      },
      clock,
    );
    return { result, outputs: { "claim-refusal": outputs.refusal } };
  }

  async function runAgentStage(route, { attempt, needs, work }) {
    const { with: given } = readJobs(route.file)[route.agentJob];
    const github = { sha: "abc", run_attempt: String(attempt) };
    const inputs = {
      "options-json": evaluate(given["options-json"].replaceAll("\\n", "\\\\n"), {
        needs: { "push-work": { outputs: {} }, ...needs },
        github,
      }),
      "stage-flags": "partitions=1",
      "retry-outcome": "failure",
    };
    const matrix = { partition: {} };
    const unitOptions = (job, stageNeeds) =>
      evaluate(STAGE_JOBS[job].with["options-json"].replaceAll("\\n", "\\\\n"), {
        inputs,
        matrix,
        needs: stageNeeds,
      });
    const clock = () => ({ attempt, now: state.now });
    const primary = runUnit(unitOptions("run-primary", {}), clock());
    const runsAgent = primary.result === "success";
    if (runsAgent) {
      state.agents += 1;
      state.mostAgents = Math.max(state.mostAgents, state.agents);
      await new Promise(setImmediate);
      state.now += work;
      state.agents -= 1;
    }
    const failed = { ...primary.outputs, outcome: "failure", provider: runsAgent ? "claude" : "" };
    const stageNeeds = {
      "run-primary": { result: "failure", outputs: failed },
      "select-fallback-partitions": { outputs: { run: "true" } },
    };
    const select = STAGE_JOBS["select-fallback-partitions"];
    const startsFallback = evaluate(select.if, { inputs, needs: stageNeeds });
    assert.equal(startsFallback, runsAgent, "a refused claim starts no fallback");
    const fallbackOptions = unitOptions("run-fallback", stageNeeds);
    if (runsAgent) assert.equal(runUnit(fallbackOptions, clock()).result, "success");
    const rerun = { attempt: attempt + 1, now: state.now };
    const hasClaim = Boolean(needs["request-issue-claim"].outputs.claim);
    assert.equal(runUnit(fallbackOptions, rerun).result, hasClaim ? "failure" : "success");
    return { runsAgent, outputs: { "claim-refusal": primary.outputs["claim-refusal"] ?? "" } };
  }

  async function start(route, options) {
    const { issue, runId, attempt = 1, failedJobsOf, work = HOUR } = options;
    const jobs = readJobs(route.file);
    const needs = route.needs(issue, runId);
    const run = findRun(route, runId);
    run.status = "in_progress";
    const github = { run_id: runId };
    if (failedJobsOf) {
      needs["request-issue-claim"] = failedJobsOf.needs["request-issue-claim"];
    } else if (evaluate(jobs["request-issue-claim"].if, { needs })) {
      needs["request-issue-claim"] = await runClaimJob(route, { run, attempt, needs });
    } else {
      needs["request-issue-claim"] = { result: "skipped", outputs: {} };
    }
    const agentJob = jobs[route.agentJob];
    assert.ok(agentJob.needs.includes("request-issue-claim"));
    const isStopped =
      needs["request-issue-claim"].result === "failure" && !agentJob.if.includes("always()");
    let stage = { runsAgent: false, outputs: {} };
    if (!isStopped && evaluate(agentJob.if, { needs })) {
      const group = evaluateTemplate(agentJob.concurrency.group, { needs, github });
      stage = await inGroup(group, () => runAgentStage(route, { attempt, needs, work }));
    }
    needs[route.agentJob] = { result: "success", outputs: stage.outputs };
    const { runsAgent } = stage;
    assert.equal(evaluate(jobs[route.publishJob].if, { needs }), runsAgent);
    if (!runsAgent) end(runId);
    const refusal =
      needs["request-issue-claim"].outputs.refusal || stage.outputs["claim-refusal"] || "";
    return { runsAgent, refusal, needs, stage };
  }

  function end(runId) {
    state.runs.find(({ id }) => id === runId).status = "completed";
  }

  return { state, start, end };
}

const routePairs = ROUTES.flatMap((first) => ROUTES.map((second) => [first, second]));

for (const [first, second] of routePairs) {
  const names = `${first.file} and ${second.file}`;

  test(`of two starts at the same moment, one runs and the other names it at once: ${names}`, async () => {
    const { start, state } = createRepository();
    const [winner, loser] = await Promise.all([
      start(first, { issue: "7", runId: 101 }),
      start(second, { issue: "7", runId: 102 }),
    ]);
    assert.deepEqual([winner.runsAgent, loser.runsAgent], [true, false]);
    assert.equal(loser.needs["request-issue-claim"].result, "failure");
    assert.match(loser.refusal, new RegExp(`${REPO_URL}/actions/runs/101 .*#7\\. Fix: `, "u"));
    assert.equal(state.mostAgents, 1);
  });

  test(`where run:implement may not read runs, still only one of two starts runs: ${names}`, async () => {
    const { start, state } = createRepository({ unreadableFor: [IMPLEMENT] });
    const starts = await Promise.all([
      start(first, { issue: "7", runId: 101 }),
      start(second, { issue: "7", runId: 102 }),
    ]);
    assert.equal(starts.filter(({ runsAgent }) => runsAgent).length, 1);
    assert.match(starts.find(({ runsAgent }) => !runsAgent).refusal, /^issue-.*Fix: /u);
    assert.equal(state.mostAgents, 1);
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
    for (const unreadableFor of [[], [IMPLEMENT]]) {
      const { start, end } = createRepository({ unreadableFor });
      await start(first, { issue: "7", runId: 101 });
      end(101);
      assert.equal((await start(second, { issue: "7", runId: 102 })).runsAgent, true);
    }
  });
}

for (const route of ROUTES) {
  test(`an open pull request holds its issue and a closed one frees it: ${route.file}`, async () => {
    for (const unreadableFor of [[], [IMPLEMENT]]) {
      const { state, start } = createRepository({ unreadableFor });
      state.pulls.push({ number: 40, headRef: "topic", closes: [7] });
      const refused = await start(route, { issue: "7", runId: 101 });
      assert.equal(refused.runsAgent, false);
      assert.ok(refused.refusal.includes(`the open pull request ${REPO_URL}/pull/40 `));
      state.pulls.length = 0;
      state.branches[7] = [
        { ref: { name: "topic", open: { totalCount: 0 }, all: { totalCount: 1 } } },
      ];
      assert.equal((await start(route, { issue: "7", runId: 102 })).runsAgent, true);
    }
  });

  test(`a pull request with a link that the token cannot read holds no issue here: ${route.file}`, async () => {
    const { state, start } = createRepository();
    state.pulls.push({ number: 40, headRef: "topic", closes: [8], unreadable: 1 });
    assert.equal((await start(route, { issue: "7", runId: 101 })).runsAgent, true);
    assert.match((await start(route, { issue: "8", runId: 102 })).refusal, /\/pull\/40 /u);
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

  test(`a full rerun is no second agent, but it is refused once another run has the issue: ${route.file}`, async () => {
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

  test(`"Re-run failed jobs" starts no agent on the check of an earlier attempt: ${route.file}`, async () => {
    const { start, end } = createRepository();
    const failed = await start(route, { issue: "7", runId: 101, work: 60 });
    assert.equal(failed.runsAgent, true);
    end(101);
    const rerun = { issue: "7", runId: 101, attempt: 2, failedJobsOf: failed };
    const refused = await start(route, rerun);
    assert.equal(refused.runsAgent, false);
    assert.match(refused.refusal, /^issue-claim-expired: .*Fix: choose "Re-run all jobs"/u);
  });

  test(`a refused start holds nothing: ${route.file}`, async () => {
    const { state, start, end } = createRepository();
    await start(route, { issue: "7", runId: 101 });
    await start(route, { issue: "7", runId: 102 });
    state.runs[1].status = "in_progress";
    end(101);
    assert.equal((await start(route, { issue: "7", runId: 103 })).runsAgent, true);
  });

  test(`an active run is found although its status changes with every read: ${route.file}`, async () => {
    const { state, start } = createRepository();
    await start(route, { issue: "7", runId: 101 });
    Object.defineProperty(state.runs[0], "status", {
      get: () => (state.runPages.at(-1) === "in_progress" ? "queued" : "in_progress"),
    });
    assert.match((await start(route, { issue: "7", runId: 102 })).refusal, /\/runs\/101 /u);
  });

  test(`no agent starts when the runs cannot be read for another reason than a missing permission: ${route.file}`, async () => {
    for (const error of [NOT_FOUND, RATE_LIMITED]) {
      const { state, start } = createRepository();
      state.runsError = error;
      await assert.rejects(start(route, { issue: "7", runId: 101 }), error);
    }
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
  }
  assert.equal(state.mostAgents, 2);
});

test("a second ad hoc run for an issue does not wait for its base branch before it is refused", () => {
  const { group } = readYaml("workflows/ad-hoc-agent.yml").concurrency;
  const groupOf = (runId, closes) =>
    evaluateTemplate(group, {
      inputs: { capability: "custom", mode: "pr", "base-branch": "main" },
      github: { run_id: runId, event: { inputs: { closes_issue: closes } } },
    });
  assert.notEqual(groupOf(101, "7"), groupOf(102, "7"));
  assert.equal(groupOf(101, ""), groupOf(102, ""));
});

test("a run is found behind a full page of other runs and in every state before its end", async () => {
  for (const status of ["in_progress", "queued", "pending", "waiting", "requested"]) {
    const { state, start } = createRepository();
    const others = Array.from({ length: PAGE_SIZE }, (_, index) => ({
      id: 1000 + index,
      status,
      jobs: [],
      referenced_workflows: [],
      created_at: new Date().toISOString(),
    }));
    state.runs.push(...others);
    await start(AD_HOC, { issue: "7", runId: 101 });
    state.runs.at(-1).status = status;
    assert.equal((await start(AD_HOC, { issue: "7", runId: 102 })).runsAgent, false, status);
  }
});

test("the list of runs is read one day back, and a rerun of an older run is still found", async () => {
  const { state, start } = createRepository();
  const createdAt = new Date(Date.now() - 2 * 24 * HOUR * 1000).toISOString();
  const old = Array.from({ length: 3 * PAGE_SIZE }, (_, index) => ({
    id: 1000 + index,
    status: "completed",
    jobs: [],
    created_at: createdAt,
  }));
  state.runs.push(...old);
  await start(AD_HOC, { issue: "7", runId: 101 });
  state.runPages.length = 0;
  assert.match((await start(AD_HOC, { issue: "7", runId: 102 })).refusal, /\/runs\/101 /u);
  assert.deepEqual(state.runPages, ["all", "in_progress"]);
});

test("run:implement sets In progress only after its claim passed", () => {
  const isStart = ({ with: inputs }) => inputs?.operation === "work:start-issue";
  const jobs = Object.values(readJobs(IMPLEMENT.file));
  assert.deepEqual(jobs.flatMap(({ steps = [] }) => steps).filter(isStart), []);
  const claim = readJobs(IMPLEMENT.file)["request-issue-claim"].steps.find(
    ({ id }) => id === "claim",
  );
  assert.equal(claim.with["start-issue"], "true");
  const { steps } = readYaml("actions/request-issue-claim/action.yml").runs;
  assert.ok(steps.findIndex(({ id }) => id === "claim") < steps.findIndex(isStart));
  const { if: condition } = steps.find(isStart);
  assert.ok(!/always\(\)|failure\(\)/u.test(condition), "a failed claim skips the step");
});

test("the agent job checks the claim before it checks out or installs anything for the agent", () => {
  assert.deepEqual(
    AGENT_STEPS.slice(0, 3).map(({ id }) => id),
    ["opts", "runner", "claim"],
  );
  assert.equal(CHECK_STEP.uses, "$/.github/actions/check-issue-claim");
  assert.equal(CHECK_STEP["continue-on-error"], undefined);
});

const orderedIssue = () => readyIssue({ author: MEMBER, authorAssociation: "MEMBER" });
const queue = (options, env) =>
  runStep("automation-work-queue.mjs", "fetchCandidateQueue", orderedIssue(), options, env);
const BY_LABEL = { EXPLICIT_ISSUE: "7", IS_MANUAL_DISPATCH: "false" };
const MANUAL = { EXPLICIT_ISSUE: "7", IS_MANUAL_DISPATCH: "true" };
const SWEEP = {};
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
    for (const env of [BY_LABEL, MANUAL]) {
      const run = await queue(options, env);
      assert.match(run.outputs["stopped-orders"], holder);
      assert.deepEqual(run.claimedIssues, ["7"]);
      const needs = { "select-work-slot": { outputs: run.outputs } };
      assert.equal(evaluate(readJobs(IMPLEMENT.file)["report-stopped-orders"].if, { needs }), true);
    }
    assert.deepEqual((await queue(options, SWEEP)).claimedIssues, ["7"]);
  });
}

test("run:implement of a free issue is not refused", async () => {
  const run = await queue({}, { EXPLICIT_ISSUE: "7" });
  assert.equal(run.outputs["stopped-orders"], "");
  assert.deepEqual(run.claimedIssues, []);
});

test("the queue says once on an issue that its linked branch has no pull request", async () => {
  const options = { branches: [TOPIC], posted: [] };
  for (let sweep = 1; sweep <= 2; sweep += 1) {
    const run = await queue(options, SWEEP);
    assert.match(run.outputs["stopped-orders"], /#7 \(branch-without-pull-request\)/u);
    assert.equal(options.posted.length, 1);
  }
  const [{ number, body }] = options.posted;
  assert.equal(number, 7);
  assert.match(body, /Continue on that branch and open its pull request, or remove the branch/u);
});

test("the queue says nothing about a linked branch that somebody already has in a pull request", async () => {
  const open = { ref: { name: "7-topic", open: { totalCount: 1 }, all: { totalCount: 1 } } };
  for (const claim of [{ branches: [open] }, { branches: [TOPIC], pulls: [PULL] }]) {
    const options = { ...claim, posted: [] };
    const run = await queue(options, SWEEP);
    assert.deepEqual([options.posted, run.outputs["stopped-orders"]], [[], ""]);
    assert.deepEqual(run.claimedIssues, ["7"]);
  }
});

test("a token that may not read runs stops neither the queue nor a start by label or by hand", async () => {
  for (const env of [SWEEP, BY_LABEL, MANUAL]) {
    const run = await queue({ refuseRuns: NOT_ALLOWED }, env);
    assert.deepEqual(
      run.candidates.map(({ number }) => number),
      [7],
    );
    assert.deepEqual([run.claimedIssues, run.outputs["stopped-orders"]], [[], ""]);
    await assert.rejects(queue({ refuseRuns: NOT_FOUND }, env), NOT_FOUND);
    await assert.rejects(queue({ refuseRuns: RATE_LIMITED }, env), RATE_LIMITED);
  }
});
