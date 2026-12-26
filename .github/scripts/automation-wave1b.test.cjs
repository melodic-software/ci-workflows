"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  now,
  queueGithub,
  readyIssue,
  repoContext,
  silentCore,
} = require("./automation-wave1b-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { requestedPermissions } = require("./workflow-permissions.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("automation-admission-ops and automation-telemetry-ops collect bounded data", async () => {
  const admissionOps = await import("./automation-admission-ops.mjs");
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-ops-");

  const admitPayload = path.join(tmpDir, "admit.json");
  await admissionOps.fetchAdmissionState({
    github: queueGithub([
      readyIssue(77, {
        labels: { nodes: [{ name: "priority:high" }] },
      }),
    ]),
    context: repoContext({ runId: 10 }),
    core: silentCore,
    env: {
      STANDARDS_DIR,
      PAYLOAD_FILE: admitPayload,
      RUN_ATTEMPT: "1",
      TARGETS: "packages/automation-core",
    },
    now,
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
    context: repoContext({ runId: 10 }),
    core: silentCore,
    env: {
      LOOKBACK_DAYS: "14",
      RUN_ID: "10",
      RUN_ATTEMPT: "1",
      PAYLOAD_FILE: telemetryPayload,
    },
    now,
  });
  const parsedTelemetry = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  assert.equal(parsedTelemetry.samples.length, 2);
});

test("automation-simplify-run and automation-tidy-ops prepare context and upsert sticky PR updates", async () => {
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const tidyOps = await import("./automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-simplify-tidy-");

  const ctxFile = path.join(tmpDir, "ctx.json");
  const planFile = path.join(tmpDir, "plan.json");
  const simplifyInput = {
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
            data: [
              { filename: ".github/workflows/ci.yml" },
              { filename: "automation.json" },
              { filename: "packages/automation-core/src/index.ts" },
            ],
          }),
        },
      },
    },
    context: repoContext(),
    core: silentCore,
    env: {
      PR_NUMBER: "99",
      RUN_ID: "1",
      RUN_ATTEMPT: "1",
      CONTEXT_FILE: ctxFile,
      PLAN_PAYLOAD_FILE: planFile,
    },
  };
  await simplifyRun.prepareSimplifyContext(simplifyInput);
  const simplifyCtx = JSON.parse(fs.readFileSync(ctxFile, "utf8"));
  assert.equal(simplifyCtx.pr_number, 99);
  assert.deepEqual(simplifyCtx.changed_files, ["packages/automation-core/src/index.ts"]);
  assert.equal(simplifyCtx.restricted_files_omitted, 2);

  await simplifyRun.prepareSimplifyContext({
    ...simplifyInput,
    env: { ...simplifyInput.env, TARGETS: ".github,.claude/" },
  });
  const restrictedPlan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  assert.deepEqual(restrictedPlan.changedFiles, []);
  assert.deepEqual(restrictedPlan.targets, []);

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
    context: repoContext(),
    core: silentCore,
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
      inputs: ["issue-number", "work-item-id", "options-json"],
      secrets: [],
      permissions: { contents: "read", "id-token": "write", issues: "write" },
    },
    "analyze-telemetry.yml": {
      inputs: [
        "lookback-days",
        "broker-url",
        "broker-audience",
        "traceparent",
        "config-path",
        "verify-proceed",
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
      inputs: ["pr-number", "base-branch", "role", "options-json"],
      secrets: [
        "AGENT_CREDENTIAL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_API_KEY",
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      ],
      permissions: { contents: "read", "id-token": "write" },
    },
    "tidy-code.yml": {
      inputs: ["base-branch", "role", "options-json"],
      secrets: [
        "AGENT_CREDENTIAL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_API_KEY",
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      ],
      permissions: { contents: "read", "id-token": "write" },
    },
  };

  for (const [file, spec] of Object.entries(expectedSurface)) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", file), "utf8");
    const doc = parseWorkflow(raw);
    const call = doc.on.workflow_call;
    assert.deepEqual(Object.keys(call.inputs || {}), spec.inputs, `${file} inputs`);
    assert.deepEqual(Object.keys(call.secrets || {}), spec.secrets, `${file} secrets`);
    assert.deepEqual(requestedPermissions(doc), spec.permissions, `${file} permissions`);
  }
});

test("queued admission preserves body and GraphQL blockedBy dependencies while unblocking closed blockers", async () => {
  const admissionOps = await import("./automation-admission-ops.mjs");
  const { WORK_READY_ISSUES_QUERY } = await import("./automation-work-queue.mjs");
  assert.match(WORK_READY_ISSUES_QUERY, /\bbody\b/u);
  assert.match(WORK_READY_ISSUES_QUERY, /\bblockedBy\(first:\s*20\)/u);

  const tmpDir = makeTemporaryDirectory("wave1b-admit-deps-");
  const payloadFile = path.join(tmpDir, "admit-deps.json");
  await admissionOps.fetchAdmissionState({
    github: queueGithub([
      {
        number: 1,
        body: "Prerequisite issue still open.",
        labels: { nodes: [] },
        issueFieldValues: { nodes: [] },
        comments: { nodes: [] },
      },
      readyIssue(2, {
        body: "Depends on #1",
      }),
      readyIssue(3, {
        body: "Wait for #99 after #99 closed.",
        blockedBy: { nodes: [{ number: 99, state: "CLOSED" }] },
      }),
    ]),
    context: repoContext({ runId: 20 }),
    core: silentCore,
    env: { PAYLOAD_FILE: payloadFile, RUN_ATTEMPT: "1", STANDARDS_DIR },
    now,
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
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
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
    context: repoContext(),
    core: silentCore,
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
    context: repoContext({ runId: 10 }),
    core: silentCore,
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });
  const telemetryDoc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const unblockRun = telemetryDoc.samples.find((s) => s.runId === "103");
  const recoveredRun = telemetryDoc.samples.find((s) => s.runId === "102");
  const fixupRun = telemetryDoc.samples.find((s) => s.runId === "105");
  const mergedPr = telemetryDoc.samples.find((s) => s.runId === "pr-55");
  assert.equal(unblockRun.unblockAttempt, true);
  assert.equal(recoveredRun.recoveryTimeMs, 30 * 60 * 1000);
  assert.equal(fixupRun.fixupCommitCount, 2);
  assert.equal(mergedPr.mergedDeployment, true);
  assert.equal(mergedPr.leadTimeMs, 60 * 60 * 1000);
  assert.equal("changeFailed" in mergedPr, false);
});

test("automation-tidy-ops persists and reloads area watermarks across clean and failed runs", async () => {
  const tidyOps = await import("./automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-tidy-wm-");
  const wmFile = path.join(tmpDir, "tidy-watermarks.json");
  const outputs = {};
  const priorDoc = JSON.stringify({
    baseBranch: "main",
    recordedAt: "2026-12-12T10:00:00Z",
    watermarks: [{ area: "packages/b", failedStreak: 2 }],
  });

  const watermarkActions = (id, createdAt, document) => ({
    listArtifactsForRepo: async () => ({
      data: {
        artifacts: [
          {
            id,
            name: "automation-tidy-watermarks",
            expired: false,
            created_at: createdAt,
            workflow_run: {
              repository_id: 123,
              head_repository_id: 123,
              head_branch: "main",
            },
          },
        ],
      },
    }),
    downloadArtifact: async () => ({ data: Buffer.from(document, "utf8") }),
  });

  await tidyOps.publishTidyResult({
    github: {
      rest: {
        actions: watermarkActions(77, "2026-12-12T10:00:00Z", priorDoc),
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext(),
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
    now,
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
        actions: watermarkActions(78, "2026-12-13T18:00:00Z", JSON.stringify(savedAfterFailure)),
        repos: {
          getBranch: async () => ({
            data: { commit: { sha: "b".repeat(40) } },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext(),
    core: silentCore,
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

test("telemetry:collect-runs excludes skipped unblock runs from rework and enriches AI runs from OTel artifacts", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-otel-enrich-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");

  const lifecycleEventA = JSON.stringify({
    schemaVersion: 1,
    eventId: "evt-code-review-1",
    eventType: "stage.completed",
    timestamp: "2026-12-13T10:02:00Z",
    stage: "code-review",
    status: "completed",
    dispatchMetadata: {
      costUsd: 0.42,
      usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 8000 },
    },
  });
  const lifecycleEventB = JSON.stringify({
    schemaVersion: 1,
    eventId: "evt-sec-review-1",
    eventType: "stage.completed",
    timestamp: "2026-12-13T10:03:00Z",
    stage: "security-review",
    status: "completed",
    dispatchMetadata: {
      costUsd: 0.58,
      usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 4000 },
    },
  });
  const spanOnlyRecord = JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                attributes: [
                  { key: "automation.cost_usd", value: { doubleValue: 0.25 } },
                  { key: "gen_ai.usage.input_tokens", value: { intValue: "500" } },
                  { key: "gen_ai.usage.output_tokens", value: { intValue: "150" } },
                  { key: "gen_ai.usage.cache_read_input_tokens", value: { intValue: "2000" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  const spoofedOversizedStoredZip = zipOf("lifecycle-event.v1.jsonl", "x".repeat(260 * 1024), 0);
  const cdOffset = spoofedOversizedStoredZip.readUInt32LE(spoofedOversizedStoredZip.length - 6);
  spoofedOversizedStoredZip.writeUInt32LE(0, cdOffset + 24);
  const { extractZipJsonlEntries } = await import("./automation-telemetry-otel.mjs");
  assert.deepEqual(extractZipJsonlEntries(spoofedOversizedStoredZip), []);

  const artifactDataById = new Map([
    [901, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventA}\n${lifecycleEventA}\n`, 8)],
    [902, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventB}\n`, 0)],
    [903, zipOf("telemetry.jsonl", `${spanOnlyRecord}\n`, 8)],
    [906, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventA}\n`, 0)],
    [907, zipOf("lifecycle-event.v1.jsonl", `${lifecycleEventA}\n`, 0)],
  ]);
  const downloadedIds = [];
  const infos = [];

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 201,
                  path: ".github/workflows/on-pull-request-unblock.yml",
                  head_branch: "feat/no-op",
                  head_sha: "aaaa1111",
                  event: "workflow_run",
                  status: "completed",
                  conclusion: "skipped",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T09:50:00Z",
                  updated_at: "2026-12-13T09:50:05Z",
                },
                {
                  id: 202,
                  path: ".github/workflows/on-pull-request-unblock.yml",
                  head_branch: "feat/real-fix",
                  head_sha: "bbbb2222",
                  event: "workflow_run",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T09:55:00Z",
                  updated_at: "2026-12-13T09:58:00Z",
                },
                {
                  id: 203,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/real-fix",
                  head_sha: "bbbb2222",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:04:00Z",
                },
                {
                  id: 204,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/fork-spoof",
                  head_sha: "cccc3333",
                  event: "pull_request",
                  head_repository: { full_name: "outsider/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:05:00Z",
                  updated_at: "2026-12-13T10:06:00Z",
                },
                {
                  id: 205,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/missing-head-repo",
                  head_sha: "dddd4444",
                  event: "pull_request",
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:07:00Z",
                  updated_at: "2026-12-13T10:08:00Z",
                },
              ],
            },
          }),
          listArtifactsForRepo: async () => ({
            data: {
              artifacts: [
                {
                  id: 901,
                  name: "automation-otel-code-review-p01-1",
                  expired: false,
                  created_at: "2026-12-13T10:02:00Z",
                  workflow_run: { id: 203 },
                },
                {
                  id: 902,
                  name: "automation-otel-security-review-p01-1",
                  expired: false,
                  created_at: "2026-12-13T10:03:00Z",
                  workflow_run: { id: 203 },
                },
                {
                  id: 903,
                  name: "automation-otel-pull-request-unblocking-p01-1",
                  expired: false,
                  created_at: "2026-12-13T09:57:00Z",
                  workflow_run: { id: 202 },
                },
                {
                  id: 904,
                  name: "automation-otel-expired-1",
                  expired: true,
                  created_at: "2026-12-13T09:57:00Z",
                  workflow_run: { id: 202 },
                },
                {
                  id: 905,
                  name: "automation-otel-download-error-1",
                  expired: false,
                  created_at: "2026-12-13T09:57:00Z",
                  workflow_run: { id: 202 },
                },
                {
                  id: 906,
                  name: "automation-otel-review-42-203-1",
                  expired: false,
                  created_at: "2026-12-13T10:04:00Z",
                  workflow_run: { id: 203 },
                },
                {
                  id: 907,
                  name: "automation-otel-code-review-fork-1",
                  expired: false,
                  created_at: "2026-12-13T10:06:00Z",
                  workflow_run: { id: 204 },
                },
              ],
            },
          }),
          downloadArtifact: async ({ artifact_id }) => {
            downloadedIds.push(artifact_id);
            if (artifact_id === 905) throw new Error("artifact temporarily unavailable");
            return { data: artifactDataById.get(artifact_id) };
          },
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 99 }),
    core: { setOutput: () => {}, info: (msg) => infos.push(msg) },
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const skippedUnblock = doc.samples.find((s) => s.runId === "201");
  const realUnblock = doc.samples.find((s) => s.runId === "202");
  const reviewRun = doc.samples.find((s) => s.runId === "203");
  const forkRun = doc.samples.find((s) => s.runId === "204");
  const missingHeadRepoRun = doc.samples.find((s) => s.runId === "205");

  assert.equal(skippedUnblock.status, "skip");
  assert.equal("unblockAttempt" in skippedUnblock, false);

  assert.equal(realUnblock.unblockAttempt, true);
  assert.equal(realUnblock.costUsd, 0.25);
  assert.equal(realUnblock.inputTokens, 500);
  assert.equal(realUnblock.outputTokens, 150);
  assert.equal(realUnblock.cacheReadTokens, 2000);

  assert.equal(reviewRun.costUsd, 1);
  assert.equal(reviewRun.inputTokens, 2000);
  assert.equal(reviewRun.outputTokens, 500);
  assert.equal(reviewRun.cacheReadTokens, 12000);

  assert.equal(forkRun.costUsd, 0);
  assert.equal(missingHeadRepoRun.costUsd, 0);
  assert.equal(downloadedIds.includes(906), false, "skips verdict-only automation-otel-review-*");
  assert.equal(downloadedIds.includes(907), false, "rejects fork PR OTel artifacts");
  assert.deepEqual(doc.otelEnrichment, {
    eligibleRuns: 2,
    enrichedRuns: 2,
    expiredOrMissingRuns: 0,
    downloadedArtifacts: 3,
    capHit: false,
  });
  assert.ok(
    infos.some((m) =>
      /OTel enrichment covered 2\/2 eligible AI run\(s\) \(3 artifact\(s\), expiredOrMissing=0, capHit=false\)/u.test(
        m,
      ),
    ),
  );
});

test("telemetry:collect-runs sums >20 OTel artifacts for a partitioned run without truncating and counts expired runs", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-otel-partitioned-");
  const telemetryPayload = path.join(tmpDir, "telemetry.json");
  const legZip = zipOf(
    "lifecycle-event.v1.jsonl",
    `${JSON.stringify({
      schemaVersion: 1,
      eventType: "stage.completed",
      stage: "code-review",
      status: "completed",
      dispatchMetadata: {
        costUsd: 0.1,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500 },
      },
    })}\n`,
    0,
  );
  const partitionedArtifacts = Array.from({ length: 25 }, (_, i) => ({
    id: 1000 + i,
    name: `automation-otel-code-review-p${String(i + 1).padStart(2, "0")}-1`,
    expired: false,
    created_at: "2026-12-13T10:02:00Z",
    workflow_run: { id: 301 },
  }));
  const infos = [];

  await telemetryOps.collectTelemetryRuns({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 300,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/old-expired",
                  head_sha: "aaaa0000",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-03T10:00:00Z",
                  updated_at: "2026-12-03T10:04:00Z",
                },
                {
                  id: 301,
                  path: ".github/workflows/on-pull-request-review.yml",
                  head_branch: "feat/large-pr",
                  head_sha: "bbbb0000",
                  event: "pull_request",
                  head_repository: { full_name: "melodic-software/ci-workflows" },
                  status: "completed",
                  conclusion: "success",
                  run_attempt: 1,
                  run_started_at: "2026-12-13T10:00:00Z",
                  updated_at: "2026-12-13T10:04:00Z",
                },
              ],
            },
          }),
          listArtifactsForRepo: async () => ({
            data: {
              artifacts: [
                ...partitionedArtifacts,
                {
                  id: 999,
                  name: "automation-otel-code-review-p01-1",
                  expired: true,
                  created_at: "2026-12-03T10:02:00Z",
                  workflow_run: { id: 300 },
                },
              ],
            },
          }),
          downloadArtifact: async () => ({ data: legZip }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext({ runId: 100 }),
    core: { setOutput: () => {}, info: (msg) => infos.push(msg) },
    env: { LOOKBACK_DAYS: "14", PAYLOAD_FILE: telemetryPayload },
    now,
  });

  const doc = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  const largeRun = doc.samples.find((s) => s.runId === "301");
  assert.equal(largeRun.costUsd, 2.5);
  assert.equal(largeRun.inputTokens, 2500);
  assert.equal(largeRun.outputTokens, 500);
  assert.equal(largeRun.cacheReadTokens, 12500);
  assert.deepEqual(doc.otelEnrichment, {
    eligibleRuns: 2,
    enrichedRuns: 1,
    expiredOrMissingRuns: 1,
    downloadedArtifacts: 25,
    capHit: false,
  });
  assert.ok(infos.some((m) => /expiredOrMissing=1, capHit=false/u.test(m)));
});
