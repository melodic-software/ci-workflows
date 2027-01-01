"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { now, repoContext, silentCore } = require("./automation-maintenance-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { requestedPermissions } = require("./workflow-permissions.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("automation-telemetry-ops collects bounded data", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("maintenance-ops-");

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
    env: { LOOKBACK_DAYS: "14", RUN_ID: "10", RUN_ATTEMPT: "1", PAYLOAD_FILE: telemetryPayload },
    now,
  });
  const parsedTelemetry = JSON.parse(fs.readFileSync(telemetryPayload, "utf8"));
  assert.equal(parsedTelemetry.samples.length, 2);
});

test("automation-simplify-run and automation-tidy-ops prepare context and upsert sticky PR updates", async () => {
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const tidyOps = await import("./automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("simplify-tidy-");

  const ctxFile = path.join(tmpDir, "ctx.json");
  const planFile = path.join(tmpDir, "plan.json");
  const simplifyInput = {
    github: {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              base: { ref: "main", repo: { full_name: "melodic-software/ci-workflows" } },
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
  assert.deepEqual(simplifyCtx.changed_files, [
    ".github/workflows/ci.yml",
    "automation.json",
    "packages/automation-core/src/index.ts",
  ]);

  const tidyPlan = path.join(tmpDir, "tidy-plan.json");
  await tidyOps.prepareTidyContext({
    github: {
      rest: {
        repos: { getBranch: async () => ({ data: { commit: { sha: "b".repeat(40) } } }) },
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

test("telemetry and cleanup workflows match runner-policy surface, omit legacy tokens, and honor zero-LLM boundaries", () => {
  const expectedSurface = {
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
      permissions: { actions: "read", contents: "read", "id-token": "write", issues: "write" },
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

test("batch simplify bootstraps first interval run and telemetry collects failure/rework/MTTR evidence", async () => {
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const tmpDir = makeTemporaryDirectory("simplify-telemetry-");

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
            data: { files: [{ filename: "packages/automation-core/src/a.ts" }] },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext(),
    core: silentCore,
    env: { RUN_ID: "3", RUN_ATTEMPT: "1", PLAN_PAYLOAD_FILE: planFile },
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
  const tmpDir = makeTemporaryDirectory("tidy-wm-");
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
            workflow_run: { repository_id: 123, head_repository_id: 123, head_branch: "main" },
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
        repos: { getBranch: async () => ({ data: { commit: { sha: "b".repeat(40) } } }) },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext(),
    core: silentCore,
    env: { BASE_BRANCH: "main", RUN_ID: "4", RUN_ATTEMPT: "1", PLAN_PAYLOAD_FILE: planFile },
    now: () => Date.parse("2026-12-13T19:00:00Z"),
  });
  const parsedPlan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  assert.deepEqual(parsedPlan.watermarks, savedAfterFailure.watermarks);
});

test("publishSimplifyResult and publishTidyResult skip write APIs cleanly when OIDC broker write token is absent", async () => {
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const tidyOps = await import("./automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("simplify-tidy-brokerless-");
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
    context: repoContext(),
    core: silentCore,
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
    context: repoContext(),
    core: silentCore,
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
    now,
  });

  assert.equal(writeApiCalled, false);
  assert.ok(fs.existsSync(wmFile));
});

test("private brokerless runs avoid forbidden pulls.list calls safely across all Wave 1B workflows", async () => {
  const telemetryOps = await import("./automation-telemetry-ops.mjs");
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const tidyOps = await import("./automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("private-brokerless-");

  const repo = { owner: "melodic-software", repo: "private-repo" };
  let pullsCalled = false;
  const privateGithub = {
    rest: {
      repos: {
        get: async () => ({ data: { private: true } }),
        listCommits: async () => ({ data: [] }),
        getBranch: async () => ({ data: { commit: { sha: "a".repeat(40) } } }),
      },
      actions: { listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [] } }) },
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

  await telemetryOps.collectTelemetryRuns({
    github: privateGithub,
    context: { repo, runId: 2 },
    core: silentCore,
    env: { HAS_READ_TOKEN: "false", PAYLOAD_FILE: path.join(tmpDir, "telemetry.json") },
  });

  await simplifyRun.prepareSimplifyContext({
    github: privateGithub,
    context: { repo },
    core: silentCore,
    env: {
      HAS_READ_TOKEN: "false",
      RUN_ID: "3",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: path.join(tmpDir, "simplify-plan.json"),
    },
  });

  await tidyOps.prepareTidyContext({
    github: privateGithub,
    context: { repo },
    core: silentCore,
    env: {
      HAS_READ_TOKEN: "false",
      RUN_ID: "4",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: path.join(tmpDir, "tidy-plan.json"),
    },
  });

  assert.equal(pullsCalled, false);
});

test("prepareBatchSimplifyContext paginates commits beyond 50 for commit-count cadence while bounding file lookups", async () => {
  const simplifyRun = await import("./automation-simplify-run.mjs");
  const tmpDir = makeTemporaryDirectory("simplify-paginated-");
  const contextFile = path.join(tmpDir, "simplify-context.json");
  const planFile = path.join(tmpDir, "simplify-plan.json");

  const page1 = Array.from({ length: 100 }, (_, i) => ({
    sha: String(i + 1).padStart(40, "0"),
    commit: { message: `feat: commit ${i + 1}`, committer: { date: "2026-12-13T12:00:00Z" } },
  }));
  const page2 = [
    ...Array.from({ length: 20 }, (_, i) => ({
      sha: String(101 + i).padStart(40, "0"),
      commit: { message: `feat: commit ${101 + i}`, committer: { date: "2026-12-12T10:00:00Z" } },
    })),
    {
      sha: "f".repeat(40),
      commit: {
        message: "chore(simplify): previous run",
        committer: { date: "2026-12-11T10:00:00Z" },
      },
    },
  ];
  let getCommitCalls = 0;

  await simplifyRun.prepareSimplifyContext({
    github: {
      rest: {
        repos: {
          listCommits: async ({ page = 1 }) => ({ data: page === 1 ? page1 : page2 }),
          getCommit: async () => {
            getCommitCalls += 1;
            return { data: { files: [{ filename: "packages/automation-core/src/a.ts" }] } };
          },
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: repoContext(),
    core: silentCore,
    env: { RUN_ID: "5", RUN_ATTEMPT: "1", CONTEXT_FILE: contextFile, PLAN_PAYLOAD_FILE: planFile },
    now,
  });

  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const ctx = JSON.parse(fs.readFileSync(contextFile, "utf8"));
  assert.equal(plan.commitsSinceLastRun, 120);
  assert.equal(plan.mergesSinceLastRun, 120);
  assert.equal(ctx.commits.length, 50);
  assert.equal(ctx.changed_files_truncated, true);
  assert.equal(getCommitCalls, 50);
});

test("publishSimplifyResult opens a pull request for pushed changes and records the run", async () => {
  const { publishSimplifyResult } = await import("./automation-simplify-run.mjs");
  const dir = makeTemporaryDirectory("simplify-publish-");
  const CHECKPOINT_FILE = path.join(dir, "checkpoint.json");
  const publish = async (env) => {
    const created = [];
    const outputs = {};
    fs.rmSync(CHECKPOINT_FILE, { force: true });
    await publishSimplifyResult({
      github: {
        rest: {
          pulls: {
            list: async () => ({ data: [] }),
            create: async ({ title, body, head, base }) => {
              created.push({ title, body, head, base });
              return { data: { number: 12 } };
            },
          },
        },
      },
      context: repoContext(),
      core: { ...silentCore, setOutput: (name, value) => (outputs[name] = value) },
      env: { CHECKPOINT_FILE, HEAD_SHA: "a".repeat(40), ...env },
    });
    const status = fs.existsSync(CHECKPOINT_FILE)
      ? JSON.parse(fs.readFileSync(CHECKPOINT_FILE, "utf8")).status
      : "";
    return { created, status, number: outputs["pr-number"] };
  };
  assert.deepEqual(await publish({ PUSHED: "true", TARGET_BRANCH: "chore/simplify-batch" }), {
    created: [
      {
        title: "chore(simplify): simplify recent changes",
        body: [
          "No related issue: periodic code simplification.",
          "",
          "## Summary",
          "- Simplifies recent changes. The run wrote no description.",
          "",
          "## Fix",
          "- See the diff of this pull request.",
          "",
          "## Verification",
          "- Nothing was recorded as checked.",
        ].join("\n"),
        head: "chore/simplify-batch",
        base: "main",
      },
    ],
    status: "opened",
    number: "12",
  });
  for (const [status, env] of [
    ["opened", { SIMPLIFY_OUTCOME: "Changes-Proposed" }],
    ["clean", { SIMPLIFY_OUTCOME: "clean" }],
    ["max-turns", { FAILURE_CLASS: "max-turns" }],
    ["failed", {}],
    ["", { SIMPLIFY_OUTCOME: "changes-proposed", HAS_WRITE_TOKEN: "false" }],
    ["", { PR_NUMBER: "x" }],
    ["", { HEAD_SHA: "main" }],
    ["", { CHECKPOINT_FILE: "" }],
  ]) {
    const expected = { created: [], status, number: "" };
    assert.deepEqual(await publish(env), expected, JSON.stringify(env));
  }
});
