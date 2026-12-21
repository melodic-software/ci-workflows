"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("fetchPrMetadataAndThreads executes closing-issues, review-threads, and open-PR GraphQL queries concurrently", async () => {
  const autoPrOps = await loadEsm("automation-pr-review-ops.mjs");
  const tmpDir = makeTemporaryDirectory("pr-parallel-gql-");
  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers = [];
  const waitBarrier = () =>
    new Promise((resolve) => {
      resolvers.push(resolve);
      if (resolvers.length === 3) {
        for (const fn of resolvers) fn();
      }
    });

  await autoPrOps.fetchPrMetadataAndThreads({
    github: {
      graphql: async (query) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await waitBarrier();
        inFlight -= 1;
        if (query.includes("closingIssuesReferences")) {
          return {
            repository: {
              pullRequest: {
                closingIssuesReferences: { totalCount: 0, nodes: [] },
              },
            },
          };
        }
        if (query.includes("reviewThreads")) {
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          };
        }
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        };
      },
      rest: {
        pulls: {
          get: async () => ({
            data: {
              user: { login: "octocat", id: 1 },
              title: "Concurrent PR",
              body: "Body",
              commits: 1,
              base: {
                sha: "a".repeat(40),
                ref: "main",
                repo: {
                  full_name: "acme/demo",
                  id: 10,
                  default_branch: "main",
                },
              },
              head: {
                ref: "feat/parallel",
                repo: { full_name: "acme/demo", id: 10 },
              },
            },
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { setOutput: () => {}, info: () => {}, warning: () => {} },
    env: {
      PR_NUMBER: "77",
      HEAD_SHA: "b".repeat(40),
      RUN_ATTEMPT: "1",
      GITHUB_REPOSITORY_ID: "10",
      META_FILE: path.join(tmpDir, "meta.json"),
      THREADS_FILE: path.join(tmpDir, "threads.json"),
      OVERLAP_OPEN_PRS_FILE: path.join(tmpDir, "open.json"),
    },
  });

  assert.equal(maxInFlight, 3);
});

test("pr-reduce-payload hydrates parallel artifact downloads and reduce-pr-verdicts renders comment inline", async () => {
  const { runPrPayloadAction } = await loadEsm("stage-pr-payloads.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
  const tmpDir = makeTemporaryDirectory("pr-inline-comment-");
  const artifactsDir = path.join(tmpDir, "review-artifacts");
  const headSha = "d".repeat(40);
  fs.mkdirSync(path.join(artifactsDir, "automation-pr-context-42-1"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(
      artifactsDir,
      "automation-pr-context-42-1",
      "partition-summary.json",
    ),
    JSON.stringify({
      coverage_mode: "full",
      partitions: [
        {
          id: "01",
          partitionId: "01",
          requiredFilesReviewed: ["src/a.ts"],
        },
      ],
    }),
  );
  fs.mkdirSync(
    path.join(
      artifactsDir,
      "automation-structured-output-code-review-p01-primary-1.json",
    ),
    { recursive: true },
  );
  fs.writeFileSync(
    path.join(
      artifactsDir,
      "automation-structured-output-code-review-p01-primary-1.json",
      "automation-structured-output-code-review-p01-primary-1.json",
    ),
    JSON.stringify({
      head_sha: headSha,
      coverage_mode: "full",
      files_reviewed: ["src/a.ts"],
      verdict: "pass",
      findings: [],
      summary: "Looks clean",
    }),
  );

  const reducePayload = path.join(tmpDir, "reduce-payload.json");
  const commentOut = path.join(tmpDir, "verdict-comment.md");
  const out = runPrPayloadAction("pr-reduce-payload", {
    REPOSITORY: "acme/demo",
    PR_NUMBER: "42",
    HEAD_SHA: headSha,
    BASE_REF: "main",
    RISK_TIER: "low",
    RISK_SCORE: "10",
    HIGH_RISK_FILES: "[]",
    OVERLAP_FINDINGS_JSON: "{}",
    COVERAGE_MODE: "full",
    PARTITION_COUNT: "1",
    RUN_ID: "900",
    CTX_RESULT: "success",
    STAGE: "code-review",
    RUN_CODE: "true",
    RUN_SEC: "false",
    RUN_SPEC: "false",
    SPEC_ENABLED: "false",
    SPEC_SKIP: "true",
    DEPENDABOT_TIER: "not-dependabot",
    RUN_ATTEMPT: "1",
    ARTIFACTS_DIR: artifactsDir,
    CONTEXT_ARTIFACT: "automation-pr-context-42-1",
    SUMMARY_FILE: path.join(tmpDir, "pr-context", "partition-summary.json"),
    OUTPUTS_DIR: path.join(tmpDir, "structured-outputs"),
    OTEL_DIR: path.join(tmpDir, "otel-outputs"),
    COMMENT_OUT: commentOut,
    REDUCE_PAYLOAD: reducePayload,
    SWITCH_FLAGS: "{}",
    IS_SAME_REPO: "true",
  });
  assert.match(out, /^needs-codex-fallback=false$/mu);

  const res = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: tmpDir,
    bundledRoot: path.resolve(__dirname, "../.."),
    configPath: "automation.json",
    stage: "",
    promptFile: "",
    jsonSchemaFile: "",
    allowWorkspaceOverride: false,
    promoteStaleVerifiers: false,
    payloadFile: reducePayload,
  });
  const reduced = JSON.parse(res.outputs["result-json"]);
  assert.equal(reduced.pipelineOutcome, "pass");
  assert.equal(fs.existsSync(commentOut), true);
  const rendered = fs.readFileSync(commentOut, "utf8");
  assert.match(rendered, /Pull Request Review Passed/u);
  assert.match(rendered, /code=pass/u);
});
