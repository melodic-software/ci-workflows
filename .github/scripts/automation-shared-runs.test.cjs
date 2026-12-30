"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { REPO_ROOT } = require("./github-module-graph.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CURRENT_RUN = 500;
const SHARED_CALLER_ID = 7;

const jobsOf = (name) =>
  parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8")).jobs;
const router = jobsOf("run-automations.yml");
const AUTOMATION = `Run Automations / ${router["run-work-implement"].name}`;
const IMPLEMENT = `${AUTOMATION} / ${jobsOf("_automation-work-implement.yml")["implement-work-item"].name}`;
const TRIAGE = `Run Automations / ${router["run-issue-triage"].name} / Triage Work Item`;
const OFF = { name: AUTOMATION, status: "completed", conclusion: "skipped" };
const RUNNING = { name: `${IMPLEMENT} / Run Agent`, status: "in_progress", conclusion: null };

const sharedRun = (id) => ({
  id,
  workflow_id: SHARED_CALLER_ID,
  path: ".github/workflows/any-caller.yml",
  run_attempt: 1,
  referenced_workflows: [
    { path: "melodic-software/ci-workflows/.github/workflows/run-automations.yml@v1" },
  ],
});

async function countActiveWork(jobsByRun, { failures = [], ...options } = {}) {
  const { listActiveWork } = await import("./automation-work-queue.mjs");
  const active = await listActiveWork({
    github: {
      paginate: async (_list, { run_id: id }) => {
        const failure = failures.shift();
        if (failure) throw failure;
        if (!jobsByRun[id]) throw new Error("no jobs");
        return jobsByRun[id];
      },
      rest: {
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: SHARED_CALLER_ID } }),
          listWorkflowRunsForRepo: async () => ({
            data: { workflow_runs: Object.keys(jobsByRun).map((id) => sharedRun(Number(id))) },
          }),
          listWorkflowRunArtifacts: async () => ({ data: { artifacts: [] } }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, runId: CURRENT_RUN },
    core: { info() {} },
    ...options,
  });
  return active.map(({ issueNumber }) => -issueNumber);
}

test("a run of the shared caller counts only while its implementation works", async () => {
  const triage = { name: TRIAGE, status: "in_progress", conclusion: null };
  const verified = {
    name: `${AUTOMATION} / Verify Trigger`,
    status: "completed",
    conclusion: "success",
  };
  const [slot, , , last] = Object.values(jobsOf("implement-work-item.yml")).map(({ name }) => ({
    name: `${IMPLEMENT} / ${name}`,
    status: "completed",
    conclusion: "success",
  }));
  const refused = { name: IMPLEMENT, status: "completed", conclusion: "skipped" };
  for (const [jobs, counted] of [
    [[triage, OFF], []],
    [[RUNNING], [400]],
    [[verified], [400]],
    [[verified, refused, triage], []],
    [[verified, { ...refused, conclusion: "cancelled" }, triage], []],
    [[verified, { ...refused, status: "queued", conclusion: null }, triage], [400]],
    [[verified, slot, triage], [400]],
    [[verified, slot, last, triage], []],
    [[verified, slot, { ...last, conclusion: "skipped" }], []],
    [[triage], [400]],
    [undefined, [400]],
  ]) {
    assert.deepEqual(await countActiveWork({ 400: jobs }), counted, JSON.stringify(jobs));
  }
});

test("an implementation counts older runs, and admission counts its own run and newer ones", async () => {
  const jobsByRun = { 400: [RUNNING], [CURRENT_RUN]: [RUNNING], 600: [RUNNING] };
  assert.deepEqual(await countActiveWork(jobsByRun), [400]);
  assert.deepEqual(await countActiveWork(jobsByRun, { countsEverySharedRun: true }), [
    400,
    CURRENT_RUN,
    600,
  ]);
});

test("a brief API failure does not make a finished implementation count", async () => {
  const briefly = { response: { headers: { "retry-after": "0.001" } } };
  const failures = [Object.assign(new Error("bad gateway"), { status: 502, ...briefly })];
  assert.deepEqual(await countActiveWork({ 400: [OFF] }, { failures }), []);
  assert.deepEqual(failures, []);
});
