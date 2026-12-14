"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("automation-admission-ops and automation-telemetry-ops collect bounded data without findings-buffer", async () => {
  const admissionOps = await loadEsm("automation-admission-ops.mjs");
  const telemetryOps = await loadEsm("automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-ops-");

  const admitPayload = path.join(tmpDir, "admit.json");
  await admissionOps.fetchAdmissionState({
    github: {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
      },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 77,
                labels: { nodes: [{ name: "priority:high" }] },
                issueFieldValues: {
                  nodes: [
                    {
                      name: "agent-ready",
                      field: { name: "Work status" },
                    },
                  ],
                },
                comments: { nodes: [] },
              },
            ],
          },
        },
      }),
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 10,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      PAYLOAD_FILE: admitPayload,
      RUN_ATTEMPT: "1",
      TARGETS: "packages/automation-core",
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });
  const parsedAdmit = JSON.parse(fs.readFileSync(admitPayload, "utf8"));
  assert.equal(parsedAdmit.candidates[0].number, 77);
  assert.deepEqual(parsedAdmit.targetsFilter, ["packages/automation-core"]);

  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 500,
                  path: ".github/workflows/run-checks.yml",
                  status: "completed",
                  conclusion: "success",
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:01:00Z",
                },
              ],
            },
          }),
        },
        pulls: {
          list: async () => ({
            data: [
              {
                number: 42,
                created_at: "2026-12-13T08:00:00Z",
                updated_at: "2026-12-13T09:00:00Z",
                merged_at: "2026-12-13T09:00:00Z",
              },
            ],
          }),
        },
      },
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 10,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      LOOKBACK_DAYS: "14",
      RUN_ID: "10",
      RUN_ATTEMPT: "1",
      PAYLOAD_FILE: telemetryPayload,
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });
  const parsedTelemetry = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  assert.equal(parsedTelemetry.samples.length, 2);
});

test("automation-simplify-run and automation-tidy-ops prepare context and upsert sticky PR updates", async () => {
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const tidyOps = await loadEsm("automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-simplify-tidy-");

  const ctxFile = path.join(tmpDir, "ctx.json");
  const planFile = path.join(tmpDir, "plan.json");
  await simplifyRun.prepareSimplifyContext({
    github: {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              base: {
                ref: "main",
                repo: { full_name: "melodic-software/ci-workflows" },
              },
              head: {
                ref: "feat/demo",
                sha: "a".repeat(40),
                repo: { full_name: "melodic-software/ci-workflows" },
              },
              title: "Demo PR",
            },
          }),
          listFiles: async () => ({
            data: [{ filename: "packages/automation-core/src/index.ts" }],
          }),
        },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      PR_NUMBER: "99",
      RUN_ID: "1",
      RUN_ATTEMPT: "1",
      CONTEXT_FILE: ctxFile,
      PLAN_PAYLOAD_FILE: planFile,
    },
  });
  const simplifyCtx = JSON.parse(fs.readFileSync(ctxFile, "utf8"));
  assert.equal(simplifyCtx.pr_number, 99);
  assert.deepEqual(simplifyCtx.changed_files, [
    "packages/automation-core/src/index.ts",
  ]);

  const tidyPlan = path.join(tmpDir, "tidy-plan.json");
  await tidyOps.prepareTidyContext({
    github: {
      rest: {
        repos: {
          getBranch: async () => ({
            data: { commit: { sha: "b".repeat(40) } },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      TARGETS: "packages/automation-core",
      RUN_ID: "2",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: tidyPlan,
    },
  });
  const parsedTidy = JSON.parse(fs.readFileSync(tidyPlan, "utf8"));
  assert.deepEqual(parsedTidy.targets, ["packages/automation-core"]);
});

test("Wave 1B workflows match runner-policy surface, omit legacy tokens, and honor zero-LLM boundaries", () => {
  const expectedSurface = {
    "admit-work-items.yml": {
      inputs: [
        "runner",
        "issue-number",
        "work-item-id",
        "targets",
        "scope",
        "command-label",
        "max-concurrent",
        "config-path",
        "broker-url",
        "broker-audience",
        "traceparent",
      ],
      secrets: [],
      permissions: { contents: "read", "id-token": "write", issues: "write" },
    },
    "analyze-telemetry.yml": {
      inputs: [
        "runner",
        "lookback-days",
        "broker-url",
        "broker-audience",
        "traceparent",
        "config-path",
      ],
      secrets: [],
      permissions: {
        actions: "read",
        contents: "read",
        "id-token": "write",
        issues: "write",
      },
    },
    "simplify-code.yml": {
      inputs: [
        "agent-runner",
        "control-runner",
        "pr-number",
        "head-sha",
        "scope",
        "base-branch",
        "targets",
        "role",
        "model",
        "preamble",
        "plugin-dirs",
        "block-outside-reads",
        "config-path",
        "broker-url",
        "broker-audience",
        "traceparent",
      ],
      secrets: [
        "AGENT_CREDENTIAL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_API_KEY",
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
        "CUSTOM_AGENT_TOKEN",
        "GEMINI_API_KEY",
        "OPENAI_API_KEY",
      ],
      permissions: { contents: "read", "id-token": "write" },
    },
    "tidy-code.yml": {
      inputs: [
        "agent-runner",
        "control-runner",
        "base-sha",
        "head-sha",
        "scope",
        "base-branch",
        "targets",
        "role",
        "model",
        "preamble",
        "plugin-dirs",
        "block-outside-reads",
        "config-path",
        "broker-url",
        "broker-audience",
        "traceparent",
      ],
      secrets: [
        "AGENT_CREDENTIAL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_API_KEY",
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
        "CUSTOM_AGENT_TOKEN",
        "GEMINI_API_KEY",
        "OPENAI_API_KEY",
      ],
      permissions: { contents: "read", "id-token": "write" },
    },
  };

  for (const [file, spec] of Object.entries(expectedSurface)) {
    const raw = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows", file),
      "utf8",
    );
    assert.doesNotMatch(
      raw,
      /findings-buffer|pr-refine/u,
      `${file} must drop legacy tokens`,
    );
    const doc = parseWorkflow(raw);
    const call = doc.on.workflow_call;
    assert.deepEqual(
      Object.keys(call.inputs || {}),
      spec.inputs,
      `${file} inputs`,
    );
    assert.deepEqual(
      Object.keys(call.secrets || {}),
      spec.secrets,
      `${file} secrets`,
    );
    assert.deepEqual(doc.permissions, spec.permissions, `${file} permissions`);
  }
});

test("queued admission preserves body and GraphQL blockedBy dependencies while unblocking closed blockers", async () => {
  const admissionOps = await loadEsm("automation-admission-ops.mjs");
  const { WORK_READY_ISSUES_QUERY } = await loadEsm(
    "automation-work-queue.mjs",
  );
  assert.match(WORK_READY_ISSUES_QUERY, /\bbody\b/u);
  assert.match(WORK_READY_ISSUES_QUERY, /\bblockedBy\(first:\s*20\)/u);

  const tmpDir = makeTemporaryDirectory("wave1b-admit-deps-");
  const payloadFile = path.join(tmpDir, "admit-deps.json");
  await admissionOps.fetchAdmissionState({
    github: {
      rest: { pulls: { list: async () => ({ data: [] }) } },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 1,
                body: "Prerequisite issue still open.",
                labels: { nodes: [] },
                issueFieldValues: { nodes: [] },
                comments: { nodes: [] },
              },
              {
                number: 2,
                body: "Depends on #1",
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: { nodes: [] },
              },
              {
                number: 3,
                body: "Wait for #99 after #99 closed.",
                blockedBy: { nodes: [{ number: 99, state: "CLOSED" }] },
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: { nodes: [] },
              },
            ],
          },
        },
      }),
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 20,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: { PAYLOAD_FILE: payloadFile, RUN_ATTEMPT: "1" },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  const parsed = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  const issue2 = parsed.candidates.find((c) => c.number === 2);
  const issue3 = parsed.candidates.find((c) => c.number === 3);
  assert.deepEqual(issue2.blockedByIds, ["1"]);
  assert.equal(issue2.blockedByCount, 1);
  assert.deepEqual(issue3.blockedByIds, ["99"]);
  assert.equal(issue3.blockedByCount, 0);
});

test("batch simplify bootstraps first interval run and telemetry collects failure/rework/MTTR evidence", async () => {
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const telemetryOps = await loadEsm("automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-simplify-telemetry-");

  const planFile = path.join(tmpDir, "simplify-plan.json");
  await simplifyRun.prepareSimplifyContext({
    github: {
      rest: {
        repos: {
          listCommits: async () => ({
            data: [
              {
                sha: "c".repeat(40),
                commit: {
                  message: "feat: recent change",
                  committer: { date: "2026-12-13T10:00:00Z" },
                },
              },
            ],
          }),
          getCommit: async () => ({
            data: {
              files: [{ filename: "packages/automation-core/src/a.ts" }],
            },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      RUN_ID: "3",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: planFile,
    },
    now: () => Date.parse("2026-12-13T15:00:00Z"),
  });
  const simplifyPlan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  assert.equal(simplifyPlan.hasPriorRun, false);
  assert.equal(simplifyPlan.hoursSinceLastRun, 5);

  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 101,
                  path: ".github/workflows/ci.yml",
                  head_branch: "main",
                  head_sha: "deadbeef",
                  event: "push",
                  status: "completed",
                  conclusion: "failure",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T09:00:00Z",
                  updated_at: "2026-12-13T09:05:00Z",
                },
                {
                  id: 102,
                  path: ".github/workflows/ci.yml",
                  head_branch: "main",
                  head_sha: "cafebabe",
                  event: "push",
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T09:30:00Z",
                  updated_at: "2026-12-13T09:35:00Z",
                },
                {
                  id: 103,
                  path: ".github/workflows/unblock-pull-request.yml",
                  head_branch: "feat/x",
                  head_sha: "11111111",
                  event: "pull_request",
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:02:00Z",
                },
                {
                  id: 104,
                  path: ".github/workflows/pr-run-checks.yml",
                  head_branch: "feat/x",
                  head_sha: "22222222",
                  event: "pull_request",
                  status: "completed",
                  conclusion: "failure",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:05:00Z",
                  updated_at: "2026-12-13T10:06:00Z",
                },
                {
                  id: 105,
                  path: ".github/workflows/pr-run-checks.yml",
                  head_branch: "feat/x",
                  head_sha: "33333333",
                  event: "pull_request",
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 2,
                  run_started_at: "2026-12-13T10:10:00Z",
                  updated_at: "2026-12-13T10:11:00Z",
                },
              ],
            },
          }),
        },
        pulls: {
          list: async () => ({
            data: [
              {
                number: 55,
                title: "feat: bad merge",
                base: { ref: "main" },
                merge_commit_sha: "deadbeef",
                created_at: "2026-12-13T08:00:00Z",
                updated_at: "2026-12-13T09:00:00Z",
                merged_at: "2026-12-13T09:00:00Z",
              },
            ],
          }),
        },
      },
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 10,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });
  const telemetryDoc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const unblockRun = telemetryDoc.samples.find((s) => s.runId === "103");
  const recoveredRun = telemetryDoc.samples.find((s) => s.runId === "102");
  const fixupRun = telemetryDoc.samples.find((s) => s.runId === "105");
  const mergedPr = telemetryDoc.samples.find((s) => s.runId === "pr-55");
  assert.equal(unblockRun.unblockAttempt, true);
  assert.equal(recoveredRun.recoveryTimeMs, 30 * 60 * 1000);
  assert.equal(fixupRun.fixupCommitCount, 2);
  assert.equal(mergedPr.changeFailed, true);
});

test("automation-tidy-ops persists and reloads area watermarks across clean and failed runs", async () => {
  const tidyOps = await loadEsm("automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-tidy-wm-");
  const wmFile = path.join(tmpDir, "tidy-watermarks.json");
  const outputs = {};
  const priorDoc = JSON.stringify({
    baseBranch: "main",
    recordedAt: "2026-12-12T10:00:00Z",
    watermarks: [{ area: "packages/b", failedStreak: 2 }],
  });

  await tidyOps.publishTidyResult({
    github: {
      rest: {
        actions: {
          listArtifactsForRepo: async () => ({
            data: {
              artifacts: [
                {
                  id: 77,
                  name: "automation-tidy-watermarks",
                  expired: false,
                  created_at: "2026-12-12T10:00:00Z",
                  workflow_run: {
                    repository_id: 123,
                    head_repository_id: 123,
                    head_branch: "main",
                  },
                },
              ],
            },
          }),
          downloadArtifact: async () => ({
            data: Buffer.from(priorDoc, "utf8"),
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      info: () => {},
    },
    env: {
      BASE_BRANCH: "main",
      PUSHED: "false",
      SELECTED_TARGETS: '["packages/a","packages/b"]',
      TIDY_MODE: "periodic-area",
      TIDY_OUTCOME: "failed",
      TIDY_SHOULD_PUBLISH: "false",
      WATERMARKS_FILE: wmFile,
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  assert.equal(outputs["watermarks-path"], wmFile);
  const savedAfterFailure = JSON.parse(fs.readFileSync(wmFile, "utf8"));
  assert.deepEqual(savedAfterFailure.watermarks, [
    { area: "packages/a", failedStreak: 1 },
    { area: "packages/b", failedStreak: 3 },
  ]);

  const planFile = path.join(tmpDir, "tidy-plan.json");
  await tidyOps.prepareTidyContext({
    github: {
      rest: {
        actions: {
          listArtifactsForRepo: async () => ({
            data: {
              artifacts: [
                {
                  id: 78,
                  name: "automation-tidy-watermarks",
                  expired: false,
                  created_at: "2026-12-13T18:00:00Z",
                  workflow_run: {
                    repository_id: 123,
                    head_repository_id: 123,
                    head_branch: "main",
                  },
                },
              ],
            },
          }),
          downloadArtifact: async () => ({
            data: Buffer.from(JSON.stringify(savedAfterFailure), "utf8"),
          }),
        },
        repos: {
          getBranch: async () => ({
            data: { commit: { sha: "b".repeat(40) } },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      BASE_BRANCH: "main",
      RUN_ID: "4",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: planFile,
    },
    now: () => Date.parse("2026-12-13T19:00:00Z"),
  });
  const parsedPlan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  assert.deepEqual(parsedPlan.watermarks, savedAfterFailure.watermarks);
});

test("admission honors size:large, max-turns, exhausted attempts, cooldown, and explicit dep states", async () => {
  const admissionOps = await loadEsm("automation-admission-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-admit-filters-");

  const queuePayloadFile = path.join(tmpDir, "queue-filters.json");
  const infos = [];
  await admissionOps.fetchAdmissionState({
    github: {
      rest: { pulls: { list: async () => ({ data: [] }) } },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 10,
                body: "",
                labels: { nodes: [{ name: "size:large" }] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: { nodes: [] },
              },
              {
                number: 11,
                body: "",
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- automation-work-failure class=max-turns attempt=1 -->",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 12,
                body: "",
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- automation-work-failure class=rate-limit attempt=1 next-after=2026-12-14T10:00:00Z -->",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 13,
                body: "Depends on #10",
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: { nodes: [] },
              },
            ],
          },
        },
      }),
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 30,
    },
    core: { setOutput: () => {}, info: (m) => infos.push(m) },
    env: { PAYLOAD_FILE: queuePayloadFile, RUN_ATTEMPT: "1" },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  const queueParsed = JSON.parse(fs.readFileSync(queuePayloadFile, "utf8"));
  assert.deepEqual(
    queueParsed.candidates.map((c) => c.number),
    [12, 13],
  );
  assert.equal(
    queueParsed.candidates[0].cooldownUntilIso,
    "2026-12-14T10:00:00Z",
  );
  assert.equal(queueParsed.candidates[1].blockedByCount, 1);
  assert.ok(infos.some((m) => /#10.*large/i.test(m)));
  assert.ok(infos.some((m) => /#11.*max-turns/i.test(m)));

  const explicitClosedDepFile = path.join(tmpDir, "explicit-closed.json");
  await admissionOps.fetchAdmissionState({
    github: {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        issues: {
          get: async ({ issue_number }) => ({
            data:
              issue_number === 20
                ? {
                    number: 20,
                    state: "open",
                    body: "Depends on #1",
                    labels: [],
                  }
                : { number: 1, state: "closed", body: "", labels: [] },
          }),
          listComments: async () => ({ data: [] }),
        },
      },
      graphql: async () => ({
        repository: {
          issue: {
            number: 20,
            issueFieldValues: {
              nodes: [{ name: "agent-ready", field: { name: "Work status" } }],
            },
            comments: { nodes: [] },
          },
        },
      }),
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 31,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      EXPLICIT_ISSUE: "20",
      IS_MANUAL_DISPATCH: "false",
      PAYLOAD_FILE: explicitClosedDepFile,
      RUN_ATTEMPT: "1",
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });
  const explicitParsed = JSON.parse(
    fs.readFileSync(explicitClosedDepFile, "utf8"),
  );
  assert.equal(explicitParsed.candidates[0].blockedByCount, 0);
});

test("publishSimplifyResult and publishTidyResult skip write APIs cleanly when OIDC broker write token is absent", async () => {
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const tidyOps = await loadEsm("automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-brokerless-");
  const checkpointFile = path.join(tmpDir, "checkpoint.json");
  const wmFile = path.join(tmpDir, "wm.json");
  let writeApiCalled = false;

  const mockGithub = {
    rest: {
      pulls: {
        list: async () => {
          writeApiCalled = true;
          return { data: [] };
        },
        create: async () => {
          writeApiCalled = true;
          return { data: { number: 1 } };
        },
      },
      issues: {
        createComment: async () => {
          writeApiCalled = true;
          return { data: { id: 1 } };
        },
      },
    },
  };

  await simplifyRun.publishSimplifyResult({
    github: mockGithub,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      PR_NUMBER: "42",
      PUSHED: "false",
      HAS_WRITE_TOKEN: "false",
      HEAD_SHA: "a".repeat(40),
      SIMPLIFY_OUTCOME: "clean",
      CHECKPOINT_FILE: checkpointFile,
    },
  });
  await tidyOps.publishTidyResult({
    github: mockGithub,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      BASE_BRANCH: "main",
      PUSHED: "false",
      HAS_WRITE_TOKEN: "false",
      SELECTED_TARGETS: '["packages/a"]',
      TIDY_MODE: "periodic-area",
      TIDY_OUTCOME: "clean",
      TIDY_SHOULD_PUBLISH: "false",
      WATERMARKS_FILE: wmFile,
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  assert.equal(writeApiCalled, false);
  assert.ok(fs.existsSync(wmFile));
});

test("private brokerless runs avoid forbidden pulls.list calls safely across all Wave 1B workflows", async () => {
  const admissionOps = await loadEsm("automation-admission-ops.mjs");
  const telemetryOps = await loadEsm("automation-telemetry-ops.mjs");
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const tidyOps = await loadEsm("automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-private-brokerless-");

  let pullsCalled = false;
  const privateGithub = {
    rest: {
      repos: {
        get: async () => ({ data: { private: true } }),
        listCommits: async () => ({ data: [] }),
        getBranch: async () => ({ data: { commit: { sha: "a".repeat(40) } } }),
      },
      actions: {
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [] } }),
      },
      pulls: {
        list: async () => {
          pullsCalled = true;
          throw new Error("should not call pulls.list without PR read token");
        },
        get: async () => {
          pullsCalled = true;
          throw new Error("should not call pulls.get without PR read token");
        },
      },
    },
  };

  await assert.rejects(
    admissionOps.fetchAdmissionState({
      github: privateGithub,
      context: {
        repo: { owner: "melodic-software", repo: "private-repo" },
        runId: 1,
      },
      core: { setOutput: () => {}, info: () => {} },
      env: {
        HAS_READ_TOKEN: "false",
        PAYLOAD_FILE: path.join(tmpDir, "admit.json"),
      },
    }),
    /Private repositories require broker-url and broker-audience/u,
  );

  await telemetryOps.collectTelemetryRuns({
    github: privateGithub,
    context: {
      repo: { owner: "melodic-software", repo: "private-repo" },
      runId: 2,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      HAS_READ_TOKEN: "false",
      PAYLOAD_FILE: path.join(tmpDir, "telemetry.json"),
    },
  });

  await simplifyRun.prepareSimplifyContext({
    github: privateGithub,
    context: { repo: { owner: "melodic-software", repo: "private-repo" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      HAS_READ_TOKEN: "false",
      RUN_ID: "3",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: path.join(tmpDir, "simplify-plan.json"),
    },
  });

  await tidyOps.prepareTidyContext({
    github: privateGithub,
    context: { repo: { owner: "melodic-software", repo: "private-repo" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      HAS_READ_TOKEN: "false",
      RUN_ID: "4",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: path.join(tmpDir, "tidy-plan.json"),
    },
  });

  assert.equal(pullsCalled, false);
});
