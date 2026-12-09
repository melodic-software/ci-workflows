"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function runGithubScript(script, { github, context, core, env }) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  const fn = new Function(
    "require",
    "github",
    "context",
    "core",
    `return (async () => {\n${script}\n})();`,
  );
  return Promise.resolve(fn(require, github, context, core)).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

async function loadAllocateWipSlots() {
  const mod = await import(
    pathToFileURL(
      path.join(REPO_ROOT, "packages/factory-core/src/slices/work/index.mjs"),
    ).href
  );
  return mod.allocateWipSlots;
}

async function loadExecuteCommand() {
  const mod = await import(
    pathToFileURL(
      path.join(REPO_ROOT, ".github/actions/run-factory-core/cli.mjs"),
    ).href
  );
  return mod.executeCommand;
}

test("factory-work.yml separates human/draft PR claimedIssues from autonomous activeWork so 4 human PRs do not starve WIP slots", async () => {
  const allocateWipSlots = await loadAllocateWipSlots();
  const { doc } = readWorkflow("factory-work.yml");
  const fetchStep = doc.jobs["select-wip-slot"].steps.find(
    (s) => s.name === "Fetch candidate queue with bounded retry",
  );
  assert.ok(fetchStep?.with?.script);

  const openHumanPrs = [
    {
      number: 21434,
      draft: true,
      body: "WIP draft\n\nCloses #21434",
      head: { ref: "feat/human-draft-1" },
      user: { login: "alice", type: "User" },
    },
    {
      number: 21424,
      draft: true,
      body: "Fixes #21424",
      head: { ref: "fix/human-draft-2" },
      user: { login: "alice", type: "User" },
    },
    {
      number: 21361,
      draft: false,
      body: "Refs: #21361",
      head: { ref: "feat/human-ready-3" },
      user: { login: "bob", type: "User" },
    },
    {
      number: 21322,
      draft: true,
      body: "Resolves #21322",
      head: { ref: "chore/human-draft-4" },
      user: { login: "alice", type: "User" },
    },
  ];

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-wip-"));
  try {
    const payloadFile = path.join(tmp, "wip-candidates.json");
    const makeGithub = () => ({
      rest: {
        pulls: { list: async () => ({ data: openHumanPrs }) },
        issues: {
          get: async ({ issue_number }) => ({
            data: { number: issue_number, labels: [] },
          }),
        },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 777 } }),
          listWorkflowRuns: async () => ({
            data: { workflow_runs: [{ id: 500 }] },
          }),
        },
      },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 21434,
                labels: { nodes: [{ name: "priority: high" }] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
              },
              {
                number: 21400,
                labels: { nodes: [{ name: "priority: medium" }] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
              },
            ],
          },
        },
      }),
    });

    await runGithubScript(fetchStep.with.script, {
      github: makeGithub(),
      context: { repo: { owner: "acme", repo: "demo" }, runId: 500 },
      core: { info: () => {} },
      env: {
        EXPLICIT_ISSUE: "",
        MAX_CONCURRENT: "4",
        CONWIP_ENABLED: "true",
        LOW_WATER: "10",
        HIGH_WATER: "25",
        BYPASS_LABELS: "[]",
        PAYLOAD_FILE: payloadFile,
      },
    });
    const autoPayload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(autoPayload.activeWork, []);
    assert.equal(autoPayload.openPullRequests.length, 4);
    const autoAlloc = allocateWipSlots(autoPayload);
    assert.equal(autoAlloc.activeCount, 0);
    assert.equal(autoAlloc.availableSlots, 4);
    assert.equal(autoAlloc.saturated, false);
    assert.deepEqual(
      autoAlloc.assignments.map((a) => [a.slotId, a.issueNumber]),
      [["slot-1", 21400]],
    );

    await runGithubScript(fetchStep.with.script, {
      github: makeGithub(),
      context: { repo: { owner: "acme", repo: "demo" }, runId: 500 },
      core: { info: () => {} },
      env: {
        EXPLICIT_ISSUE: "21499",
        MAX_CONCURRENT: "4",
        CONWIP_ENABLED: "true",
        LOW_WATER: "10",
        HIGH_WATER: "25",
        BYPASS_LABELS: "[]",
        PAYLOAD_FILE: payloadFile,
      },
    });
    const explicitPayload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    const explicitAlloc = allocateWipSlots(explicitPayload);
    assert.equal(explicitAlloc.activeCount, 0);
    assert.equal(explicitAlloc.availableSlots, 4);
    assert.equal(explicitAlloc.saturated, false);
    assert.deepEqual(
      explicitAlloc.assignments.map((a) => [a.slotId, a.issueNumber]),
      [["slot-1", 21499]],
    );

    const executeCommand = await loadExecuteCommand();
    const cliResult = executeCommand({
      command: "allocate-wip-slots",
      payloadFile,
      workspaceDir: REPO_ROOT,
    });
    assert.equal(cliResult.outputs["selected-issue"], "21499");
    assert.equal(cliResult.outputs["slot-id"], "slot-1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-work.yml counts autonomous factory PRs and earlier in-progress runs in activeWork while ignoring Dependabot PRs", async () => {
  const allocateWipSlots = await loadAllocateWipSlots();
  const { doc } = readWorkflow("factory-work.yml");
  const fetchStep = doc.jobs["select-wip-slot"].steps.find(
    (s) => s.name === "Fetch candidate queue with bounded retry",
  );
  assert.ok(fetchStep?.with?.script);

  const mixedPrs = [
    {
      number: 1,
      draft: false,
      body: "Automated branch without explicit body ref",
      head: { ref: "factory/issue-500" },
      user: { login: "alice", type: "User" },
    },
    {
      number: 2,
      draft: false,
      body: "Fixes #501",
      head: { ref: "fix/bot-branch" },
      user: { login: "factory-app[bot]", type: "Bot" },
    },
    {
      number: 3,
      draft: false,
      body: "Upstream changelog:\nFixes #999",
      head: { ref: "dependabot/npm/demo" },
      user: { login: "dependabot[bot]", type: "Bot" },
    },
    {
      number: 4,
      draft: true,
      body: "Closes #600 and Resolves #601",
      head: { ref: "feat/human-multi" },
      user: { login: "bob", type: "User" },
    },
  ];

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-mixed-"));
  try {
    const payloadFile = path.join(tmp, "wip-candidates.json");
    const github = {
      rest: {
        pulls: { list: async () => ({ data: mixedPrs }) },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 777 } }),
          listWorkflowRuns: async () => ({
            data: { workflow_runs: [{ id: 900 }, { id: 1000 }, { id: 1100 }] },
          }),
        },
      },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 601,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
              },
              {
                number: 999,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
              },
            ],
          },
        },
      }),
    };

    await runGithubScript(fetchStep.with.script, {
      github,
      context: { repo: { owner: "acme", repo: "demo" }, runId: 1000 },
      core: { info: () => {} },
      env: {
        EXPLICIT_ISSUE: "",
        MAX_CONCURRENT: "4",
        CONWIP_ENABLED: "true",
        LOW_WATER: "10",
        HIGH_WATER: "25",
        BYPASS_LABELS: "[]",
        PAYLOAD_FILE: payloadFile,
      },
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(payload.activeWork, [
      { issueNumber: -900, slotId: "slot-1" },
    ]);
    assert.equal(payload.openPullRequests.length, 4);

    const alloc = allocateWipSlots(payload);
    assert.equal(alloc.activeCount, 3);
    assert.equal(alloc.availableSlots, 1);
    assert.equal(alloc.saturated, false);
    assert.deepEqual(
      alloc.assignments.map((a) => [a.slotId, a.issueNumber]),
      [["slot-4", 999]],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
