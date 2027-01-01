import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import actionsExpression from "../../scripts/actions-expression.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { detectEarlierPass, RunEverything, readOptions } from "./detect.mjs";

const { evaluate } = actionsExpression;
const { parseWorkflow } = workflowYaml;

const id = (digit) => digit.repeat(40);
const BASE = id("a");
const HEAD = id("b");
const GROUP = id("c");
const TESTED = id("d");
const TREE = id("e");
const SHARED = id("f");
const REPO = "/repos/o/r";
const WORKFLOW = ".github/workflows/pr-require-checks.yml";
const GROUP_BRANCH = `gh-readonly-queue/main/pr-3-${BASE}`;
const COMMIT_RUNS = `${REPO}/actions/workflows/1/runs`;
const GROUP_RUNS = `${COMMIT_RUNS}?event=merge_group&branch=${encodeURIComponent(GROUP_BRANCH)}&per_page=100`;
const NOW = Date.parse("2026-12-23T12:00:00Z");
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const shared = [{ path: "o/shared/checks.yml@main", sha: SHARED }];

function world() {
  const earlier = {
    id: 7,
    run_number: 70,
    workflow_id: 1,
    event: "pull_request",
    head_sha: HEAD,
    head_branch: "feat/x",
    head_repository: { id: 5 },
    actor: { id: 9 },
    triggering_actor: { id: 9 },
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    created_at: at(5),
    display_title: `${TESTED}: feat: add x`,
    referenced_workflows: structuredClone(shared),
  };
  return {
    env: {
      GITHUB_EVENT_NAME: "merge_group",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "8",
      GITHUB_SERVER_URL: "https://github.com",
      MAX_AGE_MINUTES: "60",
      SKIPPABLE_JOBS: "Test\nAudit",
      LIVE_REPOSITORIES: "o/rules",
    },
    event: {
      merge_group: { head_ref: `refs/heads/${GROUP_BRANCH}`, head_sha: GROUP, base_sha: BASE },
    },
    trusted: new Set([9]),
    earlier,
    jobs: [
      { name: "Core", conclusion: "success" },
      { name: `Test (\${{ matrix.part }})`, conclusion: "skipped" },
      { name: "CI Status", conclusion: "success" },
    ],
    answers: {
      [GROUP_RUNS]: { total_count: 1, workflow_runs: [{ id: 8 }] },
      [`${REPO}/actions/runs/8`]: {
        id: 8,
        event: "merge_group",
        head_branch: GROUP_BRANCH,
        head_sha: GROUP,
        workflow_id: 1,
        path: WORKFLOW,
        repository: { id: 5 },
        referenced_workflows: structuredClone(shared),
      },
      [`${REPO}/pulls/3`]: {
        number: 3,
        head: { sha: HEAD, ref: "feat/x", repo: { id: 5, full_name: "o/r" } },
      },
      [COMMIT_RUNS]: { total_count: 1, workflow_runs: [earlier] },
      [`${REPO}/pulls`]: [
        { number: 3, head: { sha: HEAD }, closed_at: null },
        { number: 2, head: { sha: id("9") }, closed_at: at(6) },
      ],
      [`${REPO}/issues/3/events`]: [{ event: "head_ref_force_pushed" }],
      "/repos/o/rules/activity": [{ timestamp: at(6) }],
      [`${REPO}/git/commits/${TESTED}`]: {
        tree: { sha: TREE },
        parents: [{ sha: BASE }, { sha: HEAD }],
      },
      [`${REPO}/git/commits/${GROUP}`]: { tree: { sha: TREE } },
      [`${REPO}/contents/${WORKFLOW}?ref=${BASE}`]: { sha: id("1") },
      [`${REPO}/contents/${WORKFLOW}?ref=${GROUP}`]: { sha: id("1") },
    },
  };
}

function find(state) {
  const answers = {
    [`${REPO}/actions/runs/7/jobs`]: { total_count: state.jobs.length, jobs: state.jobs },
    ...state.answers,
  };
  return detectEarlierPass({
    read: async (path) => answers[path] ?? answers[path.split("?")[0]] ?? null,
    env: state.env,
    event: state.event,
    trusted: state.trusted,
    options: readOptions(state.env),
    now: NOW,
  });
}

test("a pass on the same files is found", async () => {
  assert.equal(await find(world()), "https://github.com/o/r/actions/runs/7");
});

const otherRun = (path, values, jobs) => (state) => {
  const run = {
    id: 6,
    run_number: 60,
    event: path === GROUP_RUNS ? "merge_group" : "pull_request",
    status: "completed",
    conclusion: "failure",
    run_attempt: 1,
    ...values,
  };
  const list = state.answers[path];
  list.total_count += 1;
  list.workflow_runs.push(run);
  state.answers[`${REPO}/actions/runs/6/jobs`] = {
    total_count: jobs.length,
    jobs: jobs.map(([name, conclusion]) => ({ name, conclusion })),
  };
};
const GATE_FAILED = ["CI Status", "failure"];

const accepted = {
  "a draft run that skipped every job": otherRun(COMMIT_RUNS, { conclusion: "skipped" }, [
    ["Core", "skipped"],
    ["CI Status", "skipped"],
  ]),
  "an older run that a newer one cancelled": otherRun(COMMIT_RUNS, { conclusion: "cancelled" }, [
    ["Core", "cancelled"],
  ]),
  "a queue run that left the queue before it ended": otherRun(
    GROUP_RUNS,
    { conclusion: "cancelled" },
    [["Core", "cancelled"]],
  ),
};

for (const [name, change] of Object.entries(accepted)) {
  test(`${name} does not hide the pass`, async () => {
    const state = world();
    change(state);
    assert.equal(await find(state), "https://github.com/o/r/actions/runs/7");
  });
}

const answer = (path, change) => (state) => change(state.answers[path], state);
const queueRun = (change) => answer(`${REPO}/actions/runs/8`, change);
const pull = (change) => answer(`${REPO}/pulls/3`, change);
const earlierRun = (values) => (state) => Object.assign(state.earlier, values);

const refusals = {
  "a push": [
    (s) => {
      s.env.GITHUB_EVENT_NAME = "push";
    },
    /only a merge queue run/u,
  ],
  "a queue run that somebody started again": [
    (s) => {
      s.env.GITHUB_RUN_ATTEMPT = "2";
    },
    /started again/u,
  ],
  "a queue branch without a pull request": [
    (s) => {
      s.event.merge_group.head_ref = "refs/heads/main";
    },
    /names no pull request/u,
  ],
  "a pull request from a fork": [
    pull((p) => {
      p.head.repo.id = 6;
    }),
    /comes from a fork/u,
  ],
  "a pull request whose fork is gone": [
    pull((p) => {
      p.head.repo = null;
    }),
    /comes from a fork/u,
  ],
  "no earlier run": [
    answer(COMMIT_RUNS, (a) => {
      a.total_count = 0;
      a.workflow_runs = [];
    }),
    /no run of this workflow/u,
  ],
  "a newer run that failed": [
    answer(COMMIT_RUNS, (a) => {
      a.total_count = 2;
      a.workflow_runs.push({ ...a.workflow_runs[0], run_number: 71, conclusion: "failure" });
    }),
    /newest run .* did not pass/u,
  ],
  "a run that is still going": [
    earlierRun({ status: "in_progress", conclusion: null }),
    /did not pass/u,
  ],
  "a run that passed after a re-run": [earlierRun({ run_attempt: 2 }), /only after a re-run/u],
  "a run above the age limit": [earlierRun({ created_at: at(61) }), /older than 60 minutes/u],
  "a run without a readable date": [earlierRun({ created_at: null }), /older than/u],
  "another workflow": [earlierRun({ workflow_id: 2 }), /another workflow/u],
  "another event": [earlierRun({ event: "workflow_dispatch" }), /another workflow, event/u],
  "a run on another branch": [
    earlierRun({ head_branch: "other" }),
    /another workflow, event or commit/u,
  ],
  "a run of a fork": [earlierRun({ head_repository: { id: 6 } }), /earlier run comes from a fork/u],
  "an untrusted actor": [earlierRun({ actor: { id: 1 } }), /trusted list/u],
  "an untrusted actor who started the run again": [
    earlierRun({ triggering_actor: { id: 1 } }),
    /trusted list/u,
  ],
  "newer shared workflows": [
    queueRun((r) => {
      r.referenced_workflows[0].sha = id("2");
    }),
    /shared workflows changed/u,
  ],
  "a run without recorded shared workflows": [
    queueRun((r, s) => {
      r.referenced_workflows = [];
      s.earlier.referenced_workflows = [];
    }),
    /shared workflows changed/u,
  ],
  "a live repository that moved": [
    (s) => {
      s.answers["/repos/o/rules/activity"][0].timestamp = at(4);
    },
    /o\/rules changed/u,
  ],
  "a live repository without a history": [
    (s) => {
      s.answers["/repos/o/rules/activity"] = [];
    },
    /could not be read/u,
  ],
  "a run that does not name its commit": [
    earlierRun({ display_title: "feat: add x" }),
    /does not name the commit/u,
  ],
  "a commit named inside the title": [
    earlierRun({ display_title: `feat: ${TESTED}: x` }),
    /does not name the commit/u,
  ],
  "a base that moved": [
    answer(`${REPO}/git/commits/${TESTED}`, (c) => {
      c.parents[0].sha = id("3");
    }),
    /base branch moved/u,
  ],
  "a tested commit of another pull request": [
    answer(`${REPO}/git/commits/${TESTED}`, (c) => {
      c.parents[1].sha = id("3");
    }),
    /base branch moved/u,
  ],
  "another tree": [
    answer(`${REPO}/git/commits/${GROUP}`, (c) => {
      c.tree.sha = id("3");
    }),
    /files differ/u,
  ],
  "a changed workflow file": [
    answer(`${REPO}/contents/${WORKFLOW}?ref=${GROUP}`, (f) => {
      f.sha = id("3");
    }),
    /changes \.github\/workflows/u,
  ],
  "a second pull request on the commit": [
    answer(`${REPO}/pulls`, (pulls) => {
      pulls[1].head.sha = HEAD;
    }),
    /exactly one pull request/u,
  ],
  "a second pull request on the commit, far back in the list": [
    (s) => {
      const old = { number: 2, head: { sha: id("9") }, closed_at: at(6) };
      const [own] = s.answers[`${REPO}/pulls`];
      s.answers[`${REPO}/pulls`] = null;
      const list = `${REPO}/pulls?state=all&head=o:feat%2Fx&per_page=100`;
      s.answers[`${list}&page=1`] = [own, ...Array(99).fill(old)];
      s.answers[`${list}&page=2`] = [own];
    },
    /exactly one pull request/u,
  ],
  "a pull request that left the commit after its run": [
    answer(`${REPO}/pulls`, (pulls) => {
      pulls[1].closed_at = at(4);
    }),
    /another pull request used this branch/u,
  ],
  "another open pull request from the branch": [
    answer(`${REPO}/pulls`, (pulls) => {
      pulls[1].closed_at = null;
    }),
    /another pull request used this branch/u,
  ],
  "a base branch that was changed": [
    answer(`${REPO}/issues/3/events`, (events) => {
      events.push({ event: "base_ref_changed" });
    }),
    /changed its base branch/u,
  ],
  "a history longer than one page": [
    (s) => {
      s.answers[`${REPO}/issues/3/events`] = Array(100).fill({ event: "labeled" });
    },
    /history could not be read/u,
  ],
  "a check that failed on the commit before a new run passed": [
    otherRun(COMMIT_RUNS, {}, [["Core", "failure"], GATE_FAILED]),
    /run 6 of the same files failed: Core$/u,
  ],
  "a check that failed before a newer run cancelled its run": [
    otherRun(COMMIT_RUNS, { conclusion: "cancelled" }, [
      ["Core", "timed_out"],
      ["Test", "cancelled"],
    ]),
    /run 6 of the same files failed: Core$/u,
  ],
  "an older run whose first attempt cannot be seen": [
    otherRun(COMMIT_RUNS, { run_attempt: 2, conclusion: "success" }, []),
    /run 6 of the same files was started again/u,
  ],
  "a queue run of the same group that failed": [
    otherRun(GROUP_RUNS, {}, [["Core", "success"], GATE_FAILED]),
    /run 6 of the same files failed: CI Status/u,
  ],
  "a queue run of the same group that is not finished": [
    otherRun(GROUP_RUNS, { status: "in_progress", conclusion: null }, []),
    /run 6 of the same files .* not finished/u,
  ],
  "a list of queue runs without this run": [
    (s) => {
      s.answers[GROUP_RUNS] = { total_count: 0, workflow_runs: [] };
    },
    /queue runs of this group could not be read/u,
  ],
  "a skipped job that the queue would run": [
    (s) => {
      s.jobs.push({ name: "Deploy Check", conclusion: "skipped" });
    },
    /did not complete: Deploy Check/u,
  ],
  "a failed job that may be skipped": [
    (s) => {
      s.jobs.push({ name: "Audit", conclusion: "failure" });
    },
    /did not complete: Audit/u,
  ],
  "jobs on a second page": [
    (s) => {
      s.answers[`${REPO}/actions/runs/7/jobs`] = { total_count: 101, jobs: s.jobs };
    },
    /jobs of run 7 could not be read/u,
  ],
};

for (const [name, [change, reason]] of Object.entries(refusals)) {
  test(`${name} makes everything run`, async () => {
    const state = world();
    change(state);
    await assert.rejects(find(state), reason);
  });
}

test("every answer that is missing makes everything run", async () => {
  for (const path of Object.keys(world().answers)) {
    const state = world();
    state.answers[path] = null;
    await assert.rejects(find(state), undefined, path);
  }
});

test("options that cannot be read make everything run", () => {
  for (const MAX_AGE_MINUTES of [undefined, "", "0", "-5", "1.5", "soon"]) {
    assert.throws(() => readOptions({ MAX_AGE_MINUTES }), RunEverything);
  }
  assert.throws(
    () => readOptions({ MAX_AGE_MINUTES: "60", LIVE_REPOSITORIES: "o/r?x=1" }),
    RunEverything,
  );
});

test("mutually exclusive run-checks single and split layouts are accepted only when the active mode succeeded", async () => {
  const singleMode = world();
  singleMode.jobs.push(
    { name: "PR Run Checks / Core Checks", conclusion: "skipped" },
    { name: "PR Run Checks / Run Repository Code Checks", conclusion: "skipped" },
    { name: "PR Run Checks / Run Checks Single / Checks", conclusion: "success" },
  );
  assert.equal(await find(singleMode), "https://github.com/o/r/actions/runs/7");

  const splitMode = world();
  splitMode.jobs.push(
    { name: "PR Run Checks / Core Checks", conclusion: "success" },
    {
      name: "PR Run Checks / Run Repository Code Checks / Run Repository Code Checks",
      conclusion: "success",
    },
    { name: "PR Run Checks / Run Checks Single", conclusion: "skipped" },
  );
  assert.equal(await find(splitMode), "https://github.com/o/r/actions/runs/7");

  const missingSingle = world();
  missingSingle.jobs.push(
    { name: "PR Run Checks / Core Checks", conclusion: "skipped" },
    { name: "PR Run Checks / Run Repository Code Checks", conclusion: "skipped" },
  );
  await assert.rejects(find(missingSingle), /did not complete: PR Run Checks \/ Core Checks/u);

  const missingRepoCode = world();
  missingRepoCode.jobs.push(
    { name: "PR Run Checks / Core Checks", conclusion: "success" },
    { name: "PR Run Checks / Run Checks Single", conclusion: "skipped" },
  );
  await assert.rejects(
    find(missingRepoCode),
    /did not complete: PR Run Checks \/ Run Checks Single/u,
  );
});

const WORKFLOWS = new URL("../../workflows/", import.meta.url);
const readJobsOf = (file) => parseWorkflow(readFileSync(new URL(file, WORKFLOWS), "utf8")).jobs;

function runChecksJobsOnPullRequest(runnerRole) {
  const context = {
    inputs: { "execution-mode": "auto", "runner-role": runnerRole },
    github: { event_name: "pull_request" },
  };
  return Object.values(readJobsOf("run-checks.yml")).flatMap((job) => {
    const name = `PR Run Checks / ${job.name}`;
    if (!evaluate(job.if, context)) return [{ name, conclusion: "skipped" }];
    if (!job.uses) return [{ name, conclusion: "success" }];
    return Object.values(readJobsOf(job.uses.split("/").at(-1))).map((called) => ({
      name: `${name} / ${called.name}`,
      conclusion: "success",
    }));
  });
}

for (const runnerRole of ["LIGHT", "BUILD"]) {
  test(`a passed pull request run of run-checks on ${runnerRole} can be reused`, async () => {
    const passed = world();
    passed.jobs.push(...runChecksJobsOnPullRequest(runnerRole));
    assert.equal(await find(passed), "https://github.com/o/r/actions/runs/7");
  });
}

test("same-repository reusable workflows match only when unchanged between base and head", async () => {
  const calledWorkflow = ".github/workflows/_checks.yml";
  const sameRepo = world();
  sameRepo.earlier.referenced_workflows = [
    { path: `o/r/${calledWorkflow}@${TESTED}`, sha: TESTED },
    ...structuredClone(shared),
  ];
  sameRepo.answers[`${REPO}/actions/runs/8`].referenced_workflows = [
    { path: `o/r/${calledWorkflow}@${GROUP}`, sha: GROUP },
    ...structuredClone(shared),
  ];
  sameRepo.answers[`${REPO}/contents/${calledWorkflow}?ref=${BASE}`] = { sha: id("4") };
  sameRepo.answers[`${REPO}/contents/${calledWorkflow}?ref=${GROUP}`] = { sha: id("4") };
  assert.equal(await find(sameRepo), "https://github.com/o/r/actions/runs/7");

  const changedCalledWorkflow = structuredClone(sameRepo);
  changedCalledWorkflow.answers[`${REPO}/contents/${calledWorkflow}?ref=${GROUP}`] = {
    sha: id("5"),
  };
  await assert.rejects(find(changedCalledWorkflow), /changes \.github\/workflows\/_checks\.yml/u);

  const wrongOwnSha = structuredClone(sameRepo);
  wrongOwnSha.answers[`${REPO}/actions/runs/8`].referenced_workflows[0].sha = id("9");
  await assert.rejects(find(wrongOwnSha), /shared workflows changed/u);
});

test("no step looks for an earlier run unless the merge queue uses selective CI", () => {
  const { steps } = parseWorkflow(
    readFileSync(new URL("action.yml", import.meta.url), "utf8"),
  ).runs;
  const runsWith = (selectiveCi, eventName = "merge_group") =>
    steps.map((step) =>
      Boolean(
        evaluate(step.if, {
          github: { event_name: eventName },
          inputs: { "merge-queue-selective-ci": selectiveCi },
        }),
      ),
    );
  const everyStep = (answer) => steps.map(() => answer);

  for (const off of ["", "false", "1"]) assert.deepEqual(runsWith(off), everyStep(false), off);
  assert.deepEqual(runsWith("true"), everyStep(true));
  assert.deepEqual(runsWith("true", "pull_request"), everyStep(false));
});
