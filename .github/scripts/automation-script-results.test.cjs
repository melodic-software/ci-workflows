"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const REPO = { owner: "acme", repo: "demo" };

const loadEsm = (name) => import(pathToFileURL(path.join(__dirname, name)).href);

function recordingCore() {
  const outputs = {};
  const messages = [];
  return {
    outputs,
    messages,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: (message) => messages.push(message),
      warning: (message) => messages.push(message),
      notice: (message) => messages.push(message),
      exportVariable: () => {},
      setFailed: () => {},
    },
  };
}

test("fetchCandidateQueue reserves a slot for each older active run and keeps them when a later read fails", async () => {
  const { fetchCandidateQueue } = await loadEsm("automation-work-queue.mjs");
  const payloadFile = path.join(makeTemporaryDirectory("slots-"), "p.json");
  const { core, messages } = recordingCore();
  const broken = {
    id: 3,
    get run_attempt() {
      throw new Error("unreadable run");
    },
  };
  await fetchCandidateQueue({
    github: {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 5 } }),
          listWorkflowRuns: async () => ({
            data: {
              workflow_runs: [
                { id: 9, run_attempt: 1 },
                { id: 7, run_attempt: 1 },
                { id: 2, run_attempt: 1 },
                { id: 1, run_attempt: 2 },
                broken,
              ],
            },
          }),
          listWorkflowRunArtifacts: async ({ run_id }) => ({
            data: { artifacts: [{ name: `automation-work-context-4${run_id}-1` }] },
          }),
        },
      },
      graphql: async () => ({}),
    },
    context: { repo: REPO, runId: 7 },
    core,
    env: { PAYLOAD_FILE: payloadFile, RUN_ATTEMPT: "1", STANDARDS_DIR },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(payloadFile, "utf8")).activeWork, [
    { issueNumber: 42, slotId: "slot-1" },
    { issueNumber: -1, slotId: "slot-2" },
  ]);
  assert.deepEqual(messages, ["Skipping active workflow-run CONWIP check: unreadable run"]);
});

for (const [name, issue, blockedBy] of [
  ["an open", { number: 5, state: "open" }, 1],
  ["a closed", { number: 5, state: "Closed" }, 0],
  ["a mismatched closed", { number: 6, state: "closed" }, 1],
  ["an unreadable", null, 1],
]) {
  test(`a manual order counts ${name} issue named in the text`, async () => {
    const { fetchCandidateQueue } = await loadEsm("automation-work-queue.mjs");
    const payloadFile = path.join(makeTemporaryDirectory("deps-"), "p.json");
    await fetchCandidateQueue({
      github: {
        rest: {
          pulls: { list: async () => ({ data: [] }) },
          issues: {
            get: async ({ issue_number }) => {
              if (issue_number === 20) {
                return {
                  data: {
                    number: 20,
                    state: "open",
                    body: "Depends on #5",
                    labels: ["priority: high", { name: "" }, { name: "bug" }],
                  },
                };
              }
              if (!issue) throw new Error("gone");
              return { data: issue };
            },
          },
        },
      },
      context: { repo: REPO, runId: 7 },
      core: recordingCore().core,
      env: {
        EXPLICIT_ISSUE: "20",
        IS_MANUAL_DISPATCH: "true",
        PAYLOAD_FILE: payloadFile,
        STANDARDS_DIR,
      },
    });
    const [candidate] = JSON.parse(fs.readFileSync(payloadFile, "utf8")).candidates;
    assert.deepEqual(candidate.labels, ["priority: high", "bug"]);
    assert.deepEqual(candidate.blockedByIds, ["5"]);
    assert.equal(candidate.blockedByCount, blockedBy);
  });
}

for (const [file, step, branch] of [
  ["automation-tidy-ops.mjs", "prepareTidyContext", "chore/tidy-code"],
  ["automation-simplify-run.mjs", "prepareSimplifyContext", "chore/simplify-batch"],
]) {
  test(`${step} looks for an open ${branch} pull request unless it cannot read them`, async () => {
    const ops = await loadEsm(file);
    const planFile = path.join(makeTemporaryDirectory("lane-pr-"), "plan.json");
    const heads = [];
    const runLane = async (hasReadToken) => {
      const { core, messages } = recordingCore();
      await ops[step]({
        github: {
          rest: {
            repos: {
              get: async () => ({ data: { private: true } }),
              listCommits: async () => ({ data: [] }),
            },
            pulls: {
              list: async ({ head }) => {
                heads.push(head);
                return { data: [{ number: 1 }] };
              },
            },
          },
        },
        context: { repo: REPO },
        core,
        env: {
          HEAD_SHA: "a".repeat(40),
          HAS_READ_TOKEN: hasReadToken,
          PLAN_PAYLOAD_FILE: planFile,
        },
      });
      const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
      return { messages, found: plan.hasOpenTidyPr ?? plan.hasOpenSimplifyPr };
    };
    assert.equal((await runLane("true")).found, true);
    assert.deepEqual(heads, [`acme:${branch}`]);
    const skipped = await runLane("false");
    assert.equal(skipped.found, false);
    assert.equal(heads.length, 1);
    assert.equal(
      skipped.messages[0],
      `Skipping open ${branch} PR check on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).`,
    );
  });
}

test("the work queue stops without a payload file", async () => {
  const { fetchCandidateQueue } = await loadEsm("automation-work-queue.mjs");
  const step = fetchCandidateQueue({
    github: { rest: { pulls: { list: async () => ({ data: [] }) } }, graphql: async () => ({}) },
    context: { repo: REPO, runId: 7 },
    core: recordingCore().core,
    env: { STANDARDS_DIR },
  });
  await assert.rejects(step, /PAYLOAD_FILE is required/u);
});
