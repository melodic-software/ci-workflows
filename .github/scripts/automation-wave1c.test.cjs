"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const STANDARDS_POLICY_CANDIDATE = path.resolve(
  REPO_ROOT,
  "..",
  "..",
  "repos",
  "github.com",
  "melodic-software",
  "standards",
  "components",
  "runner-policy",
  "policy.json",
);
const ALT_STANDARDS_POLICY = path.join(
  os.homedir(),
  "repos",
  "github.com",
  "melodic-software",
  "standards",
  "components",
  "runner-policy",
  "policy.json",
);

async function loadMjs(fileName) {
  return import(pathToFileURL(path.join(__dirname, fileName)).href);
}

test("scan-architecture.yml and run-mutation-tests.yml match runner-policy contracts 1:1 with split runners and retention bounds", () => {
  const expectedArchInputs = [
    "agent-runner",
    "control-runner",
    "role",
    "options-json",
  ];
  const expectedMutationInputs = [
    "agent-runner",
    "control-runner",
    "head-sha",
    "role",
    "options-json",
  ];
  const expectedSecrets = [
    "AGENT_CREDENTIAL",
    "CLAUDE_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CUSTOM_AGENT_TOKEN",
    "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
  ];

  const archDoc = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/scan-architecture.yml"),
      "utf8",
    ),
  );
  const mutDoc = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/run-mutation-tests.yml"),
      "utf8",
    ),
  );

  for (const [doc, expectedInputs, label] of [
    [archDoc, expectedArchInputs, "scan-architecture.yml"],
    [mutDoc, expectedMutationInputs, "run-mutation-tests.yml"],
  ]) {
    const call = doc.on.workflow_call;
    assert.deepEqual(
      Object.keys(call.inputs).sort(),
      [...expectedInputs].sort(),
      `${label} inputs must match runner-policy allowedInputs 1:1`,
    );
    assert.equal(call.inputs["agent-runner"].required, true);
    assert.equal(call.inputs["agent-runner"].default, undefined);
    assert.equal(call.inputs["control-runner"].required, true);
    assert.equal(call.inputs["control-runner"].default, undefined);
    assert.equal(call.inputs.role.default, "automations");
    assert.deepEqual(
      Object.keys(call.secrets).sort(),
      expectedSecrets,
      `${label} secrets must match runner-policy 1:1`,
    );
    assert.deepEqual(doc.permissions, {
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

  const triageOpts = String(
    mutDoc.jobs["triage-survivors"].with["options-json"] ?? "",
  );
  assert.match(
    triageOpts,
    /"partition-matrix":/u,
    "triage-survivors must use a distinct partition-matrix namespace to avoid structured-output artifact collisions",
  );
  assert.match(triageOpts, /t01/u);

  const policyPath = [STANDARDS_POLICY_CANDIDATE, ALT_STANDARDS_POLICY].find(
    (p) => fs.existsSync(p),
  );
  if (policyPath) {
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    const contracts = policy.approvedReusableWorkflowContracts;
    const archAllowed = new Set(
      contracts[
        "melodic-software/ci-workflows/.github/workflows/scan-architecture.yml"
      ].allowedInputs,
    );
    for (const inputName of Object.keys(archDoc.on.workflow_call.inputs)) {
      assert.ok(
        archAllowed.has(inputName),
        `scan-architecture.yml input ${inputName} must be allowed by runner-policy`,
      );
    }
    const mutAllowed = new Set(
      contracts[
        "melodic-software/ci-workflows/.github/workflows/run-mutation-tests.yml"
      ].allowedInputs,
    );
    for (const inputName of Object.keys(mutDoc.on.workflow_call.inputs)) {
      assert.ok(
        mutAllowed.has(inputName),
        `run-mutation-tests.yml input ${inputName} must be allowed by runner-policy`,
      );
    }
  }
});

test("automation-architecture-ops and automation-mutation-ops publish issues and upsert sticky comments", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave1c-ops-test-"));
  try {
    const { fetchOpenArchitectureIssues, publishArchitectureProposals } =
      await loadMjs("automation-architecture-ops.mjs");
    const { publishMutationReport } = await loadMjs(
      "automation-mutation-ops.mjs",
    );
    const { stageWorkflowPayload } = await loadMjs(
      "stage-workflow-payload.mjs",
    );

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
      core,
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
    assert.equal(outputs["created-issues-count"], "1");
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
        COMMENT_BODY:
          "<!-- automation-run-mutation-tests -->\nCommit PR report",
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
        COMMENT_BODY:
          "<!-- automation-run-mutation-tests -->\nScheduled main report",
      },
    });
    assert.equal(outputs["target-number"], "");
    assert.equal(outputs["published-comment-id"], "");
    assert.equal(updatedComments.length, 3);
    assert.equal(createdComments.length, 0);
    assert.match(
      fs.readFileSync(summaryPath, "utf8"),
      /Scheduled main report/u,
    );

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
    assert.match(
      fs.readFileSync(ghOutputPath, "utf8"),
      /mutation-gen-context-101-1/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
