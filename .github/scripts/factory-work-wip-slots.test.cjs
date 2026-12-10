"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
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

    await runFactoryScriptStep(fetchStep, {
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

    await runFactoryScriptStep(fetchStep, {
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

    await runFactoryScriptStep(fetchStep, {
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

test("factory-work-ops skips Size: large issues and failure-blocked issues while logging skip reasons", async () => {
  const allocateWipSlots = await loadAllocateWipSlots();
  const {
    WORK_READY_ISSUES_QUERY,
    fetchCandidateQueue,
  } = require("./factory-work-ops.cjs");
  assert.match(
    WORK_READY_ISSUES_QUERY,
    /comments\(last:\s*30\)\s*\{\s*nodes\s*\{\s*body\s+author\s*\{\s*__typename\s+login\s*\}\s*\}\s*\}/u,
  );

  const nowMs = Date.parse("2026-12-10T01:00:00.000Z");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-filter-"));
  try {
    const payloadFile = path.join(tmp, "wip-candidates.json");
    const infoLogs = [];
    const github = {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 777 } }),
          listWorkflowRuns: async () => ({
            data: { workflow_runs: [{ id: 1000 }] },
          }),
        },
      },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 101,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "large", field: { name: "Size" } },
                    { name: "critical", field: { name: "Priority" } },
                  ],
                },
                comments: { nodes: [] },
              },
              {
                number: 102,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "medium", field: { name: "Size" } },
                    { name: "critical", field: { name: "Priority" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- factory-work-failure class=max-turns attempt=1 -->\nExceeded maxTurns.",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 103,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "small", field: { name: "Size" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- factory-work-failure class=push-work attempt=2 next-after=2026-12-09T20:00:00.000Z -->\nEscalated.",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 104,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "small", field: { name: "Size" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- factory-work-failure class=rate-limit next-after=2026-12-10T01:10:00.000Z -->\nCooling down.",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 105,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "medium", field: { name: "Size" } },
                    { name: "high", field: { name: "Priority" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- factory-work-failure class=other attempt=1 next-after=2026-12-10T00:30:00.000Z -->\nCooldown elapsed.",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
            ],
          },
        },
      }),
    };

    await fetchCandidateQueue({
      github,
      context: { repo: { owner: "acme", repo: "demo" }, runId: 1000 },
      core: { info: (msg) => infoLogs.push(msg) },
      now: () => nowMs,
      env: {
        EXPLICIT_ISSUE: "",
        MAX_CONCURRENT: "4",
        CONWIP_ENABLED: "false",
        LOW_WATER: "10",
        HIGH_WATER: "25",
        BYPASS_LABELS: "[]",
        PAYLOAD_FILE: payloadFile,
      },
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(
      payload.candidates.map((c) => c.number),
      [105],
    );
    assert.ok(
      infoLogs.some((m) => m.includes("#101") && m.includes("large")),
      infoLogs.join("\n"),
    );
    assert.ok(
      infoLogs.some((m) => m.includes("#102") && m.includes("max-turns")),
      infoLogs.join("\n"),
    );
    assert.ok(
      infoLogs.some((m) => m.includes("#103") && m.includes("attempt=2")),
      infoLogs.join("\n"),
    );
    assert.ok(
      infoLogs.some((m) => m.includes("#104") && m.includes("cooldown")),
      infoLogs.join("\n"),
    );

    const alloc = allocateWipSlots(payload);
    assert.deepEqual(
      alloc.assignments.map((a) => [a.slotId, a.issueNumber]),
      [["slot-1", 105]],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-work-ops extracts active issue numbers from earlier run context artifacts and falls back to -run.id", async () => {
  const allocateWipSlots = await loadAllocateWipSlots();
  const { fetchCandidateQueue } = require("./factory-work-ops.cjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-dedupe-"));
  try {
    const payloadFile = path.join(tmp, "wip-candidates.json");
    const infoLogs = [];
    const github = {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 777 } }),
          listWorkflowRuns: async () => ({
            data: {
              workflow_runs: [
                { id: 801 },
                { id: 802 },
                { id: 803 },
                { id: 900 },
              ],
            },
          }),
          listWorkflowRunArtifacts: async ({ run_id }) => {
            if (run_id === 801) {
              return {
                data: {
                  artifacts: [
                    { name: "unrelated-artifact" },
                    { name: "factory-work-context-201-1" },
                  ],
                },
              };
            }
            if (run_id === 802) {
              return { data: { artifacts: [] } };
            }
            if (run_id === 803) {
              throw new Error("transient artifacts read error");
            }
            throw new Error(`unexpected run_id ${run_id}`);
          },
        },
      },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 201,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "critical", field: { name: "Priority" } },
                  ],
                },
                comments: { nodes: [] },
              },
              {
                number: 202,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                    { name: "medium", field: { name: "Priority" } },
                  ],
                },
                comments: { nodes: [] },
              },
            ],
          },
        },
      }),
    };

    await fetchCandidateQueue({
      github,
      context: { repo: { owner: "acme", repo: "demo" }, runId: 900 },
      core: { info: (msg) => infoLogs.push(msg) },
      env: {
        EXPLICIT_ISSUE: "",
        MAX_CONCURRENT: "4",
        CONWIP_ENABLED: "false",
        LOW_WATER: "10",
        HIGH_WATER: "25",
        BYPASS_LABELS: "[]",
        PAYLOAD_FILE: payloadFile,
      },
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(payload.activeWork, [
      { issueNumber: 201, slotId: "slot-1" },
      { issueNumber: -802, slotId: "slot-2" },
      { issueNumber: -803, slotId: "slot-3" },
    ]);
    assert.ok(
      infoLogs.some((m) => m.includes("803")),
      "expected fallback log for artifact query error",
    );

    const alloc = allocateWipSlots(payload);
    assert.equal(alloc.activeCount, 3);
    assert.equal(alloc.availableSlots, 1);
    assert.deepEqual(
      alloc.assignments.map((a) => [a.slotId, a.issueNumber]),
      [["slot-4", 202]],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-work-ops matches context artifacts to active run_attempt and falls back to -run.id before current attempt uploads", async () => {
  const {
    fetchCandidateQueue,
    resolveActiveRunIssueNumber,
  } = require("./factory-work-ops.cjs");
  const repo = { owner: "acme", repo: "demo" };
  const makeArtifactsGithub = (byRunId) => ({
    rest: {
      actions: {
        listWorkflowRunArtifacts: async ({ run_id }) => ({
          data: { artifacts: byRunId[run_id] || [] },
        }),
      },
    },
  });

  const github = makeArtifactsGithub({
    701: [
      { name: "factory-work-context-201-1" },
      { name: "factory-work-context-209-2" },
    ],
    702: [{ name: "factory-work-context-201-1" }],
  });

  assert.equal(
    await resolveActiveRunIssueNumber(github, repo, 701, { info: () => {} }, 2),
    209,
  );
  assert.equal(
    await resolveActiveRunIssueNumber(github, repo, 702, { info: () => {} }, 2),
    -702,
  );
  assert.equal(
    await resolveActiveRunIssueNumber(github, repo, 702, { info: () => {} }),
    201,
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-attempt-"));
  try {
    const payloadFile = path.join(tmp, "wip-candidates.json");
    await fetchCandidateQueue({
      github: {
        rest: {
          pulls: { list: async () => ({ data: [] }) },
          actions: {
            getWorkflowRun: async () => ({ data: { workflow_id: 777 } }),
            listWorkflowRuns: async () => ({
              data: {
                workflow_runs: [
                  { id: 701, run_attempt: 2 },
                  { id: 702, run_attempt: 2 },
                  { id: 900, run_attempt: 1 },
                ],
              },
            }),
            listWorkflowRunArtifacts:
              github.rest.actions.listWorkflowRunArtifacts,
          },
        },
        graphql: async () => ({
          repository: {
            issues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        }),
      },
      context: { repo, runId: 900 },
      core: { info: () => {} },
      env: {
        EXPLICIT_ISSUE: "",
        MAX_CONCURRENT: "4",
        CONWIP_ENABLED: "false",
        LOW_WATER: "10",
        HIGH_WATER: "25",
        BYPASS_LABELS: "[]",
        PAYLOAD_FILE: payloadFile,
      },
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(payload.activeWork, [
      { issueNumber: 209, slotId: "slot-1" },
      { issueNumber: -702, slotId: "slot-2" },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
