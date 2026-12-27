"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { commitFiles, git } = require("./git-fixtures.cjs");
const { writeStagedPrompts } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

test("hasReviewWorkflowOfBase checks local trust paths at mergeBase and baseSha and fails closed when absent", async () => {
  const { hasReviewWorkflowOfBase } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { REVIEW_CALLER_PATH } = await loadEsm("packages/automation-core/src/index.ts");
  const check = (callerYaml, mutate, { baseTipCallerYaml } = {}) => {
    const repoDir = makeTemporaryDirectory("inc-base-caller-");
    git(repoDir, "init", "--quiet", "--initial-branch=main");
    const baseFiles = {
      ".github/workflows/helper.yml": "name: base\n",
      "packages/automation-core/src/index.ts": "export const v = 1;\n",
      "vendor/yaml.min.cjs": "module.exports = {};\n",
      "package.json": '{"name":"demo"}\n',
      "package-lock.json": '{"lockfileVersion":3}\n',
      "docs/guide.md": "base\n",
    };
    if (callerYaml !== null) baseFiles[REVIEW_CALLER_PATH] = callerYaml;
    const mergeBase = commitFiles(repoDir, baseFiles);
    git(repoDir, "checkout", "--quiet", "-b", "feat/pr");
    const headSha = commitFiles(repoDir, mutate);
    let baseSha = mergeBase;
    if (baseTipCallerYaml !== undefined) {
      git(repoDir, "checkout", "--quiet", "main");
      baseSha = commitFiles(repoDir, {
        [REVIEW_CALLER_PATH]: baseTipCallerYaml,
      });
    }
    return hasReviewWorkflowOfBase(
      repoDir,
      process.env,
      { event: "pull_request", head_sha: headSha },
      mergeBase,
      baseSha,
    );
  };
  const localBlock = "jobs:\n  review:\n    uses: ./.github/workflows/review-pull-request.yml\n";
  const localDollar = "jobs:\n  review:\n    uses: $/.github/workflows/review-pull-request.yml\n";
  const localFlow = "jobs:\n  review: { uses: ./.github/workflows/review-pull-request.yml }\n";
  const external =
    "jobs:\n  review:\n    uses: melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main\n";
  assert.equal(check(localBlock, { ".github/workflows/helper.yml": "name: pr\n" }), false);
  assert.equal(check(localDollar, { ".github/workflows/helper.yml": "name: pr\n" }), false);
  assert.equal(check(localFlow, { ".github/workflows/helper.yml": "name: pr\n" }), false);
  assert.equal(
    check(localBlock, {
      "packages/automation-core/src/index.ts": "export const v = 2;\n",
    }),
    false,
  );
  assert.equal(check(localBlock, { "package.json": '{"name":"demo","imports":{}}\n' }), false);
  assert.equal(check(localBlock, { "package-lock.json": '{"lockfileVersion":4}\n' }), false);
  assert.equal(
    check(localBlock, { "vendor/yaml.min.cjs": "module.exports = { pwned: true };\n" }),
    false,
    "local caller rejects vendor edit",
  );
  assert.equal(check(localBlock, { "docs/guide.md": "ok\n" }), true);
  assert.equal(check(external, { ".github/workflows/helper.yml": "name: pr\n" }), true);
  assert.equal(
    check(external, {
      "packages/automation-core/src/index.ts": "export const v = 2;\n",
    }),
    true,
  );
  assert.equal(
    check(external, {
      [REVIEW_CALLER_PATH]: "jobs:\n  review:\n    uses: evil/repo/.github/workflows/x.yml@main\n",
    }),
    false,
  );
  assert.equal(check(null, { "docs/guide.md": "ok\n" }), false, "absent caller at mergeBase");
  assert.equal(
    check(null, { ".github/workflows/helper.yml": "name: pr\n" }),
    false,
    "absent caller at mergeBase with workflow edit",
  );
  assert.equal(
    check(
      external,
      { ".github/workflows/helper.yml": "name: pr\n" },
      { baseTipCallerYaml: localBlock },
    ),
    false,
    "local caller introduced at baseSha rejects .github edit",
  );
  assert.equal(
    check(
      external,
      { "packages/automation-core/src/index.ts": "export const v = 2;\n" },
      { baseTipCallerYaml: localDollar },
    ),
    false,
    "local dollar caller introduced at baseSha rejects packages edit",
  );
  assert.equal(
    check(external, { "docs/guide.md": "ok\n" }, { baseTipCallerYaml: localBlock }),
    true,
    "local caller at baseSha allows unrelated doc edit",
  );
  assert.equal(
    check(external, { "docs/guide.md": "ok\n" }, { baseTipCallerYaml: null }),
    false,
    "absent caller at baseSha fails closed",
  );
  assert.equal(
    check(
      "jobs:\n  review:\n    runs-on: ubuntu-slim\n    steps:\n      - run: node .github/scripts/x.mjs\n",
      { "docs/guide.md": "ok\n" },
    ),
    false,
    "caller with run steps is rejected",
  );
  assert.equal(
    check("jobs:\n  review:\n    uses: ./actions/custom.yml\n", { "docs/guide.md": "ok\n" }),
    false,
    "caller with local uses outside .github/workflows is rejected",
  );
  assert.equal(
    check("jobs:\n  review:\n    uses: other-org/other-repo/.github/workflows/review.yml@main\n", {
      "docs/guide.md": "ok\n",
    }),
    false,
    "caller with untrusted remote workflow is rejected",
  );
  assert.equal(
    hasReviewWorkflowOfBase(
      REPO_ROOT,
      process.env,
      { event: "pull_request", head_sha: "a".repeat(40) },
      "b".repeat(40),
      "",
    ),
    false,
    "empty baseSha fails closed",
  );
});

test("resolveIncrementalReviewState rejects retargeted PRs and multi-base branch history even when artifact names main", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { CANONICAL_REVIEW_WORKFLOW_REF, REVIEW_CALLER_PATH } = await loadEsm(
    "packages/automation-core/src/index.ts",
  );
  const { REVIEW_STATE_SCHEMA_VERSION } = await loadEsm(
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review-types.ts",
  );
  const tmp = makeTemporaryDirectory("inc-retarget-");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir);
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  const baseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]:
      "jobs:\n  review:\n    uses: melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main\n",
    "docs/guide.md": "base\n",
  });
  const priorHead = commitFiles(repoDir, { "docs/guide.md": "round 1\n" });
  const headSha = commitFiles(repoDir, { "docs/guide.md": "round 2\n" });
  const contentHash = "a".repeat(64);
  const partition = {
    id: "01",
    partitionId: "partition-01",
    contentHash,
    requiredFilesReviewed: ["docs/guide.md"],
  };
  const repository = { full_name: "melodic-software/demo" };
  const policySha = "e".repeat(40);

  const runResolve = async ({
    state,
    baseHistory,
    headRef = "feat/demo",
    runHeadBranch = "feat/demo",
    runPullRequests = [{ number: 77 }],
  }) => {
    const contextDir = fs.mkdtempSync(path.join(tmp, "ctx-"));
    writeStagedPrompts(contextDir);
    fs.writeFileSync(
      path.join(contextDir, "partition-summary.json"),
      JSON.stringify({ tier: 1, partitions: [partition] }),
    );
    const outputs = {};
    const listQueries = [];
    await resolveIncrementalReviewState({
      github: {
        graphql: async () => {
          if (baseHistory instanceof Error) throw baseHistory;
          return baseHistory;
        },
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (query) => {
              listQueries.push(query);
              return {
                data: {
                  workflow_runs: state
                    ? [
                        {
                          id: 5001,
                          run_attempt: 1,
                          path: REVIEW_CALLER_PATH,
                          event: "pull_request",
                          status: "completed",
                          conclusion: "success",
                          ...(runHeadBranch ? { head_branch: runHeadBranch } : {}),
                          head_sha: priorHead,
                          repository,
                          head_repository: repository,
                          pull_requests: runPullRequests,
                          referenced_workflows: [{ path: CANONICAL_REVIEW_WORKFLOW_REF }],
                        },
                      ]
                    : [],
                },
              };
            },
            listWorkflowRunArtifacts: async () => ({
              data: {
                artifacts: [
                  {
                    id: 888,
                    name: "automation-review-state-77-5001-1",
                    expired: false,
                  },
                ],
              },
            }),
            downloadArtifact: async () => ({
              data: zipOf("review-state.json", JSON.stringify(state), 8),
            }),
          },
          checks: {
            listForRef: async () => ({
              data: {
                check_runs: [
                  {
                    conclusion: "success",
                    head_sha: priorHead,
                    details_url: "https://github.com/melodic-software/demo/actions/runs/5001/job/1",
                    app: { slug: "github-actions" },
                  },
                ],
              },
            }),
          },
        },
      },
      context: {
        eventName: headRef ? "pull_request" : "workflow_run",
        repo: { owner: "melodic-software", repo: "demo" },
      },
      core: { setOutput: (k, v) => (outputs[k] = v), info: () => {} },
      env: {
        GITHUB_WORKSPACE: repoDir,
        ...(headRef ? { GITHUB_HEAD_REF: headRef } : {}),
        GITHUB_RUN_ID: "7000",
        PR_NUMBER: "77",
        HEAD_SHA: headSha,
        BASE_SHA: baseSha,
        BASE_REF: "main",
        MERGE_BASE: baseSha,
        EVENT_NAME: headRef ? "pull_request" : "workflow_run",
        MERGE_RISK_TIER: "low",
        PARTITION_MATRIX: JSON.stringify({
          partition: [{ id: "01", partition_id: "partition-01" }],
        }),
        CONTEXT_DIR: contextDir,
        CI_WORKFLOWS_SHA: policySha,
      },
    });
    return { outputs, listQueries };
  };

  const makeHistory = ({
    baseChanges = [],
    sameBranch = [
      {
        number: 77,
        baseRefName: "main",
        isCrossRepository: false,
        baseChanges: { nodes: [] },
      },
    ],
    hasNextPage = false,
  } = {}) => ({
    repository: {
      pullRequest: {
        headRefName: "feat/demo",
        baseRefName: "main",
        baseChanges: { nodes: baseChanges },
      },
      pullRequests: {
        pageInfo: { hasNextPage },
        nodes: sameBranch,
      },
    },
  });

  const { outputs: first } = await runResolve({ state: null, baseHistory: makeHistory() });
  const snapshot = {
    verdict: "pass",
    provenance: "none",
    findings_count: 0,
    partitions: [
      {
        partition_id: "partition-01",
        content_hash: contentHash,
        files: ["docs/guide.md"],
        verdict: "pass",
        provenance: "none",
        findings: [],
      },
    ],
  };
  const state = {
    schema_version: REVIEW_STATE_SCHEMA_VERSION,
    repository: repository.full_name,
    pr_number: 77,
    run_id: 5001,
    run_attempt: 1,
    base_ref: "main",
    base_sha: baseSha,
    merge_base: baseSha,
    head_sha: priorHead,
    origin_security_reviewed_sha: priorHead,
    policy_digest: first["policy-digest"],
    unseen_files: [],
    round: 3,
    merge_risk_tier: "low",
    code_review: snapshot,
    security_review: snapshot,
  };

  for (const [label, baseHistory] of [
    ["BaseRefChangedEvent", makeHistory({ baseChanges: [{ __typename: "BaseRefChangedEvent" }] })],
    [
      "AutomaticBaseChangeSucceededEvent",
      makeHistory({
        baseChanges: [{ __typename: "AutomaticBaseChangeSucceededEvent" }],
      }),
    ],
    [
      "earlier same-branch PR to another base",
      makeHistory({
        sameBranch: [
          {
            number: 66,
            baseRefName: "feat/other",
            isCrossRepository: false,
            baseChanges: { nodes: [] },
          },
        ],
      }),
    ],
    [
      "earlier same-branch PR with a base change",
      makeHistory({
        sameBranch: [
          {
            number: 66,
            baseRefName: "main",
            isCrossRepository: false,
            baseChanges: { nodes: [{ __typename: "BaseRefChangedEvent" }] },
          },
        ],
      }),
    ],
    ["truncated same-branch PR page", makeHistory({ hasNextPage: true })],
    ["GraphQL lookup failure", new Error("network failure")],
  ]) {
    const { outputs: blocked } = await runResolve({ state, baseHistory });
    assert.equal(blocked["review-round"], "1", `${label} must reject prior review round`);
    assert.equal(
      blocked["code-carried-forward"],
      "false",
      `${label} must not carry forward code review`,
    );
    assert.equal(
      blocked["security-carried-forward"],
      "false",
      `${label} must not carry forward security review`,
    );
  }

  const { outputs: forkSameBranch } = await runResolve({
    state,
    baseHistory: makeHistory({
      sameBranch: [
        {
          number: 99,
          baseRefName: "feat/other",
          isCrossRepository: true,
          baseChanges: { nodes: [] },
        },
      ],
    }),
  });
  assert.equal(forkSameBranch["review-round"], "4");
  assert.equal(forkSameBranch["security-carried-forward"], "true");

  const workflowRunLookup = await runResolve({
    state,
    headRef: "",
    baseHistory: makeHistory(),
  });
  assert.equal(workflowRunLookup.listQueries[0].branch, "feat/demo");
  assert.equal(workflowRunLookup.outputs["review-round"], "4");
  assert.equal(workflowRunLookup.outputs["security-carried-forward"], "true");

  const crossBranchWorkflowRun = await runResolve({
    state,
    headRef: "",
    runHeadBranch: "feat/other-branch",
    runPullRequests: [],
    baseHistory: makeHistory(),
  });
  assert.equal(crossBranchWorkflowRun.outputs["review-round"], "1");
  assert.equal(crossBranchWorkflowRun.outputs["code-carried-forward"], "false");
  assert.equal(crossBranchWorkflowRun.outputs["security-carried-forward"], "false");

  const missingBranchRun = await runResolve({
    state,
    headRef: "",
    runHeadBranch: null,
    runPullRequests: [],
    baseHistory: makeHistory(),
  });
  assert.equal(missingBranchRun.outputs["review-round"], "1");
  assert.equal(missingBranchRun.outputs["security-carried-forward"], "false");
});
