"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const {
  CI_WORKFLOWS_REPOSITORY,
  FIRST_PARTY_WORKFLOW_REFS,
} = require("#automation-core/code-hosting");
const { commitFiles, git } = require("./git-fixtures.cjs");
const { listAttemptJobs, stageReviewContext } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const { branch, tag } = FIRST_PARTY_WORKFLOW_REFS;
const workflows = `${CI_WORKFLOWS_REPOSITORY}/.github/workflows`;
const external = `jobs:\n  review:\n    uses: ${workflows}/review-pull-request.yml@${branch}\n`;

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
    return hasReviewWorkflowOfBase({
      cwd: repoDir,
      gitEnv: process.env,
      run: { event: "pull_request", head_sha: headSha },
      mergeBase,
      baseSha,
    });
  };
  const localBlock = "jobs:\n  review:\n    uses: ./.github/workflows/review-pull-request.yml\n";
  const localDollar = "jobs:\n  review:\n    uses: $/.github/workflows/review-pull-request.yml\n";
  const localFlow = "jobs:\n  review: { uses: ./.github/workflows/review-pull-request.yml }\n";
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
    hasReviewWorkflowOfBase({
      cwd: REPO_ROOT,
      gitEnv: process.env,
      run: { event: "pull_request", head_sha: "a".repeat(40) },
      mergeBase: "b".repeat(40),
      baseSha: "",
    }),
    false,
    "empty baseSha fails closed",
  );
});

test("every remote job of a review caller must use an allowed shared workflow ref", async () => {
  const { classifyCallerWorkflow } = await import("./automation-pr-review-caller.mjs");
  const classify = (ref) =>
    classifyCallerWorkflow(
      `${external}  trigger:\n    uses: ${workflows}/verify-trigger.yml@${ref}\n`,
    );
  assert.equal(classify(tag), "remote");
  assert.equal(classify("v2"), "unsafe");
  assert.equal(classify("evil"), "unsafe");
});

test("resolveWorkflowsRepository ignores GITHUB_ACTION_REPOSITORY=actions/github-script and validates WORKFLOWS_REPOSITORY", async () => {
  const { DEFAULT_WORKFLOWS_REPOSITORY, resolveWorkflowsRepository } = await loadEsm(
    ".github/scripts/automation-pr-review-caller.mjs",
  );
  assert.equal(
    resolveWorkflowsRepository({ GITHUB_ACTION_REPOSITORY: "actions/github-script" }),
    DEFAULT_WORKFLOWS_REPOSITORY,
  );
  assert.equal(
    resolveWorkflowsRepository({
      GITHUB_ACTION_REPOSITORY: "actions/github-script",
      WORKFLOWS_REPOSITORY: "acme/ci-workflows",
    }),
    "acme/ci-workflows",
  );
  assert.throws(
    () => resolveWorkflowsRepository({ WORKFLOWS_REPOSITORY: "not a repo slug" }),
    /owner\/repo/u,
  );
});

test("resolveIncrementalReviewState rejects retargeted PRs and multi-base branch history even when artifact names main", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { buildCanonicalReviewWorkflowRef, REVIEW_CALLER_PATH } = await loadEsm(
    "packages/automation-core/src/index.ts",
  );
  const CANONICAL_REVIEW_WORKFLOW_REF = buildCanonicalReviewWorkflowRef(
    "melodic-software/ci-workflows",
  );
  const { REVIEW_STATE_SCHEMA_VERSION } = await loadEsm(
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review-types.ts",
  );
  const tmp = makeTemporaryDirectory("inc-retarget-");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir);
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  const baseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]: external,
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
    stageReviewContext(contextDir);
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
            listJobsForWorkflowRunAttempt: listAttemptJobs,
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
    coverage_complete: true,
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
    ["null same-branch PR node", makeHistory({ sameBranch: [null] })],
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

test("workflow_dispatch runs must sit on the trusted base commit, refuse tag spoofing, and never crowd out PR runs", async () => {
  const { hasReviewWorkflowOfBase, resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { buildCanonicalReviewWorkflowRef, REVIEW_CALLER_PATH } = await loadEsm(
    "packages/automation-core/src/index.ts",
  );
  const CANONICAL_REVIEW_WORKFLOW_REF = buildCanonicalReviewWorkflowRef(
    "melodic-software/ci-workflows",
  );
  const { REVIEW_STATE_SCHEMA_VERSION } = await loadEsm(
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review-types.ts",
  );
  const tmp = makeTemporaryDirectory("inc-dispatch-trust-");
  const originDir = path.join(tmp, "origin.git");
  fs.mkdirSync(originDir);
  git(originDir, "init", "--bare", "--quiet");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir);
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  git(repoDir, "remote", "add", "origin", originDir);
  const baseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]: `jobs:\n  review:\n    uses: ${CANONICAL_REVIEW_WORKFLOW_REF}\n`,
    "docs/guide.md": "base\n",
  });
  git(repoDir, "push", "--quiet", "origin", "main");
  git(repoDir, "checkout", "--quiet", "-b", "feat/demo");
  const priorHead = commitFiles(repoDir, { "docs/guide.md": "round 1\n" });
  const headSha = commitFiles(repoDir, { "docs/guide.md": "round 2\n" });

  git(repoDir, "checkout", "--quiet", "--orphan", "forged-branch");
  const forgedSha = commitFiles(repoDir, { "docs/guide.md": "forged\n" });
  git(repoDir, "checkout", "--quiet", "feat/demo");

  for (const event of ["workflow_dispatch", "workflow_run"]) {
    assert.equal(
      hasReviewWorkflowOfBase({
        cwd: repoDir,
        gitEnv: process.env,
        run: { event, head_sha: baseSha },
        mergeBase: baseSha,
        baseSha,
        baseRef: "main",
      }),
      true,
      `${event} on baseSha is accepted`,
    );
    assert.equal(
      hasReviewWorkflowOfBase({
        cwd: repoDir,
        gitEnv: process.env,
        run: { event, head_sha: forgedSha },
        mergeBase: baseSha,
        baseSha,
        baseRef: "main",
      }),
      false,
      `${event} on commit not on baseSha is rejected`,
    );
  }

  git(originDir, "update-ref", "refs/tags/main", baseSha);
  for (const event of ["workflow_dispatch", "workflow_run"]) {
    assert.equal(
      hasReviewWorkflowOfBase({
        cwd: repoDir,
        gitEnv: process.env,
        run: { event, head_sha: baseSha },
        mergeBase: baseSha,
        baseSha,
        baseRef: "main",
      }),
      false,
      `${event} is rejected when a remote-only tag collides with baseRef`,
    );
  }
  git(originDir, "update-ref", "-d", "refs/tags/main");

  git(repoDir, "checkout", "--quiet", "main");
  const newerBaseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]: `jobs:\n  review:\n    uses: ${CANONICAL_REVIEW_WORKFLOW_REF}\n    with: {}\n`,
  });
  const alteredBaseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]: `jobs:\n  review:\n    uses: ${CANONICAL_REVIEW_WORKFLOW_REF}\n`,
  });
  git(repoDir, "checkout", "--quiet", "feat/demo");
  for (const event of ["workflow_dispatch", "workflow_run"]) {
    assert.equal(
      hasReviewWorkflowOfBase({
        cwd: repoDir,
        gitEnv: process.env,
        run: { event, head_sha: newerBaseSha },
        mergeBase: baseSha,
        baseSha: alteredBaseSha,
        baseRef: "main",
      }),
      false,
      `${event} on ancestor commit with different caller blob is rejected`,
    );
  }

  const contentHash = "a".repeat(64);
  const partition = {
    id: "01",
    partitionId: "partition-01",
    contentHash,
    requiredFilesReviewed: ["docs/guide.md"],
  };
  const repository = { full_name: "melodic-software/demo" };
  const otherDispatches = Array.from({ length: 6 }, (_, idx) => ({
    id: 6100 + idx,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: baseSha,
    repository,
    head_repository: repository,
    pull_requests: [],
    referenced_workflows: [{ path: CANONICAL_REVIEW_WORKFLOW_REF }],
  }));
  const ownRun = {
    id: 5001,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_branch: "feat/demo",
    head_sha: priorHead,
    repository,
    head_repository: repository,
    pull_requests: [{ number: 77 }],
    referenced_workflows: [{ path: CANONICAL_REVIEW_WORKFLOW_REF }],
  };

  const runWithRuns = async (state) => {
    const contextDir = fs.mkdtempSync(path.join(tmp, "ctx-"));
    stageReviewContext(contextDir);
    fs.writeFileSync(
      path.join(contextDir, "partition-summary.json"),
      JSON.stringify({ tier: 1, partitions: [partition] }),
    );
    const outputs = {};
    await resolveIncrementalReviewState({
      github: {
        graphql: async () => ({
          repository: {
            pullRequest: {
              headRefName: "feat/demo",
              baseRefName: "main",
              baseChanges: { nodes: [] },
            },
            pullRequests: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  number: 77,
                  baseRefName: "main",
                  isCrossRepository: false,
                  baseChanges: { nodes: [] },
                },
              ],
            },
          },
        }),
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (query) => ({
              data: {
                workflow_runs: state
                  ? [...otherDispatches, ownRun].filter(
                      (r) =>
                        (!query.branch || r.head_branch === query.branch) &&
                        (!query.event || r.event === query.event),
                    )
                  : [],
              },
            }),
            listJobsForWorkflowRunAttempt: listAttemptJobs,
            listWorkflowRunArtifacts: async ({ run_id }) => ({
              data: {
                artifacts:
                  run_id === 5001
                    ? [{ id: 888, name: "automation-review-state-77-5001-1", expired: false }]
                    : [
                        {
                          id: 999,
                          name: `automation-review-state-999-${run_id}-1`,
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
            listForRef: async ({ ref }) => ({
              data: {
                check_runs:
                  ref === priorHead
                    ? [
                        {
                          conclusion: "success",
                          head_sha: priorHead,
                          details_url:
                            "https://github.com/melodic-software/demo/actions/runs/5001/job/1",
                          app: { slug: "github-actions" },
                        },
                      ]
                    : [],
              },
            }),
          },
        },
      },
      context: { eventName: "pull_request", repo: { owner: "melodic-software", repo: "demo" } },
      core: { setOutput: (k, v) => (outputs[k] = v), info: () => {} },
      env: {
        GITHUB_WORKSPACE: repoDir,
        GITHUB_HEAD_REF: "feat/demo",
        GITHUB_RUN_ID: "7000",
        PR_NUMBER: "77",
        HEAD_SHA: headSha,
        BASE_SHA: baseSha,
        BASE_REF: "main",
        MERGE_BASE: baseSha,
        EVENT_NAME: "pull_request",
        MERGE_RISK_TIER: "low",
        PARTITION_MATRIX: JSON.stringify({
          partition: [{ id: "01", partition_id: "partition-01" }],
        }),
        CONTEXT_DIR: contextDir,
        CI_WORKFLOWS_SHA: "e".repeat(40),
      },
    });
    return outputs;
  };

  const first = await runWithRuns(null);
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
    coverage_complete: true,
    round: 2,
    merge_risk_tier: "low",
    code_review: snapshot,
    security_review: snapshot,
  };
  const reused = await runWithRuns(state);
  assert.equal(reused["review-round"], "3");
  assert.equal(reused["security-carried-forward"], "true");
});
