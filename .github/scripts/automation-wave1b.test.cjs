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
