"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { requestedPermissions } = require("./workflow-permissions.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("scan-architecture.yml matches its workflow contract 1:1 with retention bounds", () => {
  const expectedInputs = ["role", "options-json"];
  const expectedSecrets = [
    "AGENT_CREDENTIAL",
    "CLAUDE_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  ];

  const archDoc = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/scan-architecture.yml"), "utf8"),
  );
  const call = archDoc.on.workflow_call;
  assert.deepEqual(
    new Set(Object.keys(call.inputs)),
    new Set(expectedInputs),
    "scan-architecture.yml inputs must match the allowedInputs of its workflow contract 1:1",
  );
  assert.equal(call.inputs.role.default, "automations");
  assert.deepEqual(
    new Set(Object.keys(call.secrets)),
    new Set(expectedSecrets),
    "scan-architecture.yml secrets must match its workflow contract 1:1",
  );
  assert.deepEqual(requestedPermissions(archDoc), {
    contents: "read",
    "id-token": "write",
    issues: "write",
  });

  for (const [jobId, job] of Object.entries(archDoc.jobs)) {
    for (const step of flattenSteps(job.steps)) {
      if (String(step.uses ?? "").startsWith("actions/upload-artifact@")) {
        assert.ok(
          step.with?.["retention-days"] === 1 ||
            step.with?.["retention-days"] === 7 ||
            step.with?.["retention-days"] === 30,
          `scan-architecture.yml#${jobId} upload-artifact must specify explicit retention-days (1, 7, or 30)`,
        );
      }
    }
  }

  const stageFilterStep = (archDoc.jobs["publish-proposals"]?.steps ?? []).find(
    (step) => step.id === "filter-payload",
  );
  assert.equal(
    stageFilterStep?.env?.SEAL_PUBLIC_KEY,
    `\${{ vars.LANE_TRANSCRIPT_PUBLIC_KEY }}`,
    "scan-architecture.yml must pass canonical vars.LANE_TRANSCRIPT_PUBLIC_KEY without legacy aliases",
  );
});

test("automation-architecture-ops fetches open issues and publishes proposals", async () => {
  const tmpDir = makeTemporaryDirectory("architecture-ops-test-");
  const { fetchOpenArchitectureIssues, publishArchitectureProposals } = await import(
    "./automation-architecture-ops.mjs"
  );

  const issuesOutFile = path.join(tmpDir, "existing-issues.json");
  const outputs = {};
  const core = { setOutput: (k, v) => (outputs[k] = v) };
  const createdIssues = [];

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
                    user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
                  },
                  { number: 13, title: "Other", user: { login: "stranger", type: "User" } },
                ]
              : [],
        }),
        create: async (args) => {
          createdIssues.push(args);
          return {
            data: { number: 77, html_url: "https://github.com/o/r/issues/77", title: args.title },
          };
        },
      },
    },
  };
  const context = { repo: { owner: "melodic-software", repo: "ci-workflows" } };

  await fetchOpenArchitectureIssues({
    github: mockGithub,
    context,
    core,
    env: { EXISTING_ISSUES_FILE: issuesOutFile },
  });
  assert.equal(outputs["open-issues-fetched"], "2");
  const fetchedIssues = JSON.parse(fs.readFileSync(issuesOutFile, "utf8"));
  assert.deepEqual(fetchedIssues[0]?.labels, ["architecture"]);
  assert.deepEqual(
    fetchedIssues.map(({ authorTrusted }) => authorTrusted),
    [true, false],
  );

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
});
