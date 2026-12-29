"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { requestedPermissions } = require("./workflow-permissions.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("scan-architecture.yml and run-mutation-tests.yml match runner-policy contracts 1:1 with retention bounds", () => {
  const expectedArchInputs = ["role", "options-json"];
  const expectedMutationInputs = ["head-sha", "role", "options-json"];
  const expectedSecrets = [
    "AGENT_CREDENTIAL",
    "CLAUDE_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  ];

  const archDoc = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/scan-architecture.yml"), "utf8"),
  );
  const mutDoc = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/run-mutation-tests.yml"), "utf8"),
  );

  for (const [doc, expectedInputs, label] of [
    [archDoc, expectedArchInputs, "scan-architecture.yml"],
    [mutDoc, expectedMutationInputs, "run-mutation-tests.yml"],
  ]) {
    const call = doc.on.workflow_call;
    assert.deepEqual(
      new Set(Object.keys(call.inputs)),
      new Set(expectedInputs),
      `${label} inputs must match runner-policy allowedInputs 1:1`,
    );
    assert.equal(call.inputs.role.default, "automations");
    assert.deepEqual(
      new Set(Object.keys(call.secrets)),
      new Set(expectedSecrets),
      `${label} secrets must match runner-policy 1:1`,
    );
    assert.deepEqual(requestedPermissions(doc), {
      contents: "read",
      "id-token": "write",
      issues: "write",
    });

    for (const [jobId, job] of Object.entries(doc.jobs)) {
      for (const step of job.steps ?? []) {
        if (String(step.uses ?? "").startsWith("actions/upload-artifact@")) {
          assert.ok(
            step.with?.["retention-days"] === 1 ||
              step.with?.["retention-days"] === 7 ||
              step.with?.["retention-days"] === 30,
            `${label}#${jobId} upload-artifact must specify explicit retention-days (1, 7, or 30)`,
          );
        }
      }
    }
  }

  const triageOpts = String(mutDoc.jobs["triage-survivors"].with["options-json"] ?? "");
  assert.match(
    triageOpts,
    /"partition-matrix":/u,
    "triage-survivors must use a distinct partition-matrix namespace to avoid structured-output artifact collisions",
  );
  assert.match(triageOpts, /t01/u);

  const stageFilterStep = (archDoc.jobs["publish-proposals"]?.steps ?? []).find(
    (step) => step.id === "filter-payload",
  );
  assert.equal(
    stageFilterStep?.env?.SEAL_PUBLIC_KEY,
    `\${{ vars.LANE_TRANSCRIPT_PUBLIC_KEY }}`,
    "scan-architecture.yml must pass canonical vars.LANE_TRANSCRIPT_PUBLIC_KEY without legacy aliases",
  );
});

test("automation-architecture-ops and automation-mutation-ops publish issues and upsert sticky comments", async () => {
  const tmpDir = makeTemporaryDirectory("scan-mutation-ops-test-");
  const { fetchOpenArchitectureIssues, publishArchitectureProposals } = await import(
    "./automation-architecture-ops.mjs"
  );
  const { publishMutationReport } = await import("./automation-mutation-ops.mjs");
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");

  const issuesOutFile = path.join(tmpDir, "existing-issues.json");
  const outputs = {};
  const core = { setOutput: (k, v) => (outputs[k] = v) };
  const createdIssues = [];
  const createdComments = [];
  const updatedComments = [];

  const mockGithub = {
    rest: {
      issues: {
        listForRepo: async ({ state }) => ({
          data:
            state === "open"
              ? [
                  {
                    number: 12,
                    title: "[Architecture] Existing",
                    state: "open",
                    body: "body",
                    labels: [{ name: "architecture" }],
                  },
                ]
              : [],
        }),
        create: async (args) => {
          createdIssues.push(args);
          return {
            data: {
              number: 77,
              html_url: "https://github.com/o/r/issues/77",
              title: args.title,
            },
          };
        },
        listComments: async () => ({
          data: [
            {
              id: 501,
              user: { login: "github-actions[bot]" },
              body: "<!-- automation-run-mutation-tests -->\nOld report",
            },
          ],
        }),
        updateComment: async (args) => {
          updatedComments.push(args);
          return { data: { id: args.comment_id } };
        },
        createComment: async (args) => {
          createdComments.push(args);
          return { data: { id: 999 } };
        },
      },
      repos: {
        listPullRequestsAssociatedWithCommit: async () => ({
          data: [{ number: 91, state: "open" }],
        }),
      },
    },
  };
  const context = {
    repo: { owner: "melodic-software", repo: "ci-workflows" },
    payload: { pull_request: { number: 88 } },
    sha: "deadbeef1234567890abcdef1234567890abcdef",
  };

  await fetchOpenArchitectureIssues({
    github: mockGithub,
    context,
    core,
    env: { EXISTING_ISSUES_FILE: issuesOutFile },
  });
  assert.equal(outputs["open-issues-fetched"], "1");
  const fetchedIssues = JSON.parse(fs.readFileSync(issuesOutFile, "utf8"));
  assert.deepEqual(fetchedIssues[0]?.labels, ["architecture"]);

  await publishArchitectureProposals({
    github: mockGithub,
    context,
    env: {
      PROPOSALS_JSON: JSON.stringify([
        {
          issueTitle: "[Architecture] Decouple module X",
          issueBody: "Body\n<!-- automation-scan-architecture -->",
          labels: ["architecture", "proposal"],
        },
      ]),
      SUMMARY_MARKDOWN: "### Scan Summary",
    },
  });
  assert.equal(createdIssues.length, 1);

  await publishMutationReport({
    github: mockGithub,
    context,
    core,
    env: {
      PR_NUMBER: "55",
      COMMENT_BODY: "<!-- automation-run-mutation-tests -->\nUpdated report",
    },
  });
  assert.equal(outputs["published-comment-id"], "501");
  assert.equal(updatedComments.length, 1);

  await publishMutationReport({
    github: mockGithub,
    context,
    core,
    env: {
      COMMENT_BODY: "<!-- automation-run-mutation-tests -->\nEvent PR report",
    },
  });
  assert.equal(outputs["published-comment-id"], "501");
  assert.equal(updatedComments.length, 2);

  await publishMutationReport({
    github: mockGithub,
    context: { repo: context.repo, sha: context.sha },
    core,
    env: {
      HEAD_SHA: context.sha,
      COMMENT_BODY: "<!-- automation-run-mutation-tests -->\nCommit PR report",
    },
  });
  assert.equal(updatedComments.length, 3);

  const summaryPath = path.join(tmpDir, "mutation-step-summary.md");
  const closedOnlyGithub = {
    ...mockGithub,
    rest: {
      ...mockGithub.rest,
      repos: {
        listPullRequestsAssociatedWithCommit: async () => ({
          data: [
            {
              number: 22905,
              state: "closed",
              merged_at: "2026-12-22T00:00:00Z",
            },
          ],
        }),
      },
    },
  };
  await publishMutationReport({
    github: closedOnlyGithub,
    context: { repo: context.repo, sha: context.sha },
    core,
    env: {
      HEAD_SHA: context.sha,
      GITHUB_STEP_SUMMARY: summaryPath,
      COMMENT_BODY: "<!-- automation-run-mutation-tests -->\nScheduled main report",
    },
  });
  assert.equal(outputs["target-number"], "");
  assert.equal(outputs["published-comment-id"], "");
  assert.equal(updatedComments.length, 3);
  assert.equal(createdComments.length, 0);
  assert.match(fs.readFileSync(summaryPath, "utf8"), /Scheduled main report/u);

  const payloadPath = path.join(tmpDir, "resolve-payload.json");
  const ghOutputPath = path.join(tmpDir, "github-output.txt");
  stageWorkflowPayload("mutation-resolve-payload", {
    RUNNER_TEMP: tmpDir,
    GITHUB_RUN_ID: "101",
    GITHUB_RUN_ATTEMPT: "1",
    MUTATION_BASE_SHA: "aaaa",
    MUTATION_HEAD_SHA: "bbbb",
    PAYLOAD_FILE: payloadPath,
    GITHUB_OUTPUT: ghOutputPath,
  });
  assert.equal(fs.existsSync(payloadPath), true);
  assert.match(fs.readFileSync(ghOutputPath, "utf8"), /mutation-gen-context-101-1/);
});

test("publishMutationReport finds its target from the event, then from the commit", async () => {
  const { publishMutationReport } = await import("./automation-mutation-ops.mjs");
  const targetOf = async ({ context, env, find }) => {
    const outputs = {};
    await publishMutationReport({
      github: {
        paginate: async () => [],
        rest: {
          issues: { listComments() {}, createComment: async () => ({ data: { id: 9 } }) },
          repos: { listPullRequestsAssociatedWithCommit: find },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" }, ...context },
      core: { setOutput: (name, value) => (outputs[name] = value) },
      env: { COMMENT_BODY: "report", ...env },
    });
    return outputs["target-number"];
  };
  const found = (data) => async () => ({ data });
  const open = { state: "open", number: 5 };
  const HEAD_SHA = "a";
  for (const [expected, given] of [
    ["8", { env: { ISSUE_NUMBER: "8" }, context: { issue: { number: 3 } } }],
    ["3", { context: { payload: { issue: { number: 3 } } } }],
    ["4", { context: { issue: { number: 4 } } }],
    ["5", { env: { HEAD_SHA }, find: found([{ state: "closed", number: 2 }, open]) }],
    ["5", { context: { sha: "b" }, find: found([open]) }],
    ["", { find: found([open]) }],
    ["", { env: { HEAD_SHA } }],
    ["", { env: { HEAD_SHA }, find: found(null) }],
    ["", { env: { HEAD_SHA }, find: found([{ ...open, number: 0 }]) }],
    ["", { env: { HEAD_SHA }, find: async () => Promise.reject(new Error("down")) }],
  ]) {
    assert.equal(await targetOf(given), expected, JSON.stringify(given));
  }
});
