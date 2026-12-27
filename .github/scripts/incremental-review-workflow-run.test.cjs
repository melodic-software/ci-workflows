"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { commitFiles, git } = require("./git-fixtures.cjs");
const { writeStagedPrompts } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

test("computeReviewContractDigest hashes all review-reachable contract files via transitive import closure and ignores unrelated repo files", async () => {
  const { collectReviewContractPaths, computeReviewContractDigest } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const realPaths = new Set(collectReviewContractPaths(REPO_ROOT));
  for (const required of [
    "package.json",
    "package-lock.json",
    "packages/automation-core/package.json",
    ".github/workflows/review-pull-request.yml",
    ".github/workflows/_resolve-pr-context.yml",
    ".github/workflows/_partitioned-agent-stage.yml",
    ".github/workflows/_execute-agent.yml",
    ".github/actions/publish-pr-verdict/action.yml",
    ".github/actions/resolve-incremental-review/action.yml",
    ".github/actions/resolve-workflow-options/action.yml",
    ".github/actions/setup-agent-runner/action.yml",
    ".github/actions/install-subprocess-isolation/action.yml",
    ".github/actions/collect-pr-review-context/action.yml",
    ".github/actions/run-automation-script/dispatch.mjs",
    ".github/actions/run-automation-script/dispatch-bash.sh",
    ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts",
    ".github/actions/run-automation-core/commands/pr-diff.ts",
    ".github/actions/run-automation-core/commands/vendored-paths.ts",
    ".github/actions/run-automation-core/commands/codex-security-finding.ts",
    ".github/scripts/automation-pr-review-state.mjs",
    ".github/scripts/automation-pr-review-caller.mjs",
    ".github/scripts/automation-pr-switch-matrix.sh",
    ".github/scripts/collect-owner-release.mjs",
    ".github/scripts/review-base-trust.mjs",
    ".github/scripts/review-contract-digest.mjs",
    ".github/scripts/pr-git.mjs",
    ".github/scripts/stage-security-coverage.mjs",
    ".github/scripts/stage-workflow-payload.mjs",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.ts",
    "packages/automation-core/src/capabilities/diff-partitioning/index.ts",
    "packages/automation-core/src/shared/agent-execution/index.ts",
  ]) {
    assert.equal(realPaths.has(required), true, `${required} must be covered by review contract`);
  }
  for (const wfRel of [
    ".github/workflows/review-pull-request.yml",
    ".github/workflows/_resolve-pr-context.yml",
    ".github/workflows/_partitioned-agent-stage.yml",
    ".github/workflows/_execute-agent.yml",
  ]) {
    const wfText = fs.readFileSync(path.join(REPO_ROOT, wfRel), "utf8");
    for (const match of wfText.matchAll(/uses:\s*\$\/(\.github\/actions\/[A-Za-z0-9._-]+)/gu)) {
      const actionYml = `${match[1]}/action.yml`;
      assert.equal(realPaths.has(actionYml), true, `${actionYml} referenced by ${wfRel}`);
    }
  }
  for (const unrelated of [
    ".github/workflows/run-checks.yml",
    ".github/workflows/merge-pull-request.yml",
    ".github/actions/run-automation-core/commands/unblock.ts",
    ".github/actions/run-automation-core/commands/checks.ts",
    ".github/actions/run-automation-core/test-helpers.ts",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.test.ts",
    "README.md",
  ]) {
    assert.equal(
      realPaths.has(unrelated),
      false,
      `${unrelated} must not bust the review contract digest`,
    );
  }

  const tmp = makeTemporaryDirectory("review-contract-digest-");
  const write = (rel, content) => {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };
  const baseFiles = {
    "package.json": '{"name":"root"}\n',
    "package-lock.json": '{"lockfileVersion":3}\n',
    "packages/automation-core/package.json": '{"name":"automation-core"}\n',
    ".github/workflows/review-pull-request.yml":
      "name: review\nsteps:\n  - uses: $/.github/actions/publish-pr-verdict\n",
    ".github/workflows/_resolve-pr-context.yml":
      "name: resolve\nsteps:\n  - uses: $/.github/actions/resolve-incremental-review\n  - uses: $/.github/actions/collect-pr-review-context\n  - uses: $/.github/actions/run-automation-core\n  - uses: $/.github/actions/run-automation-script\n    with:\n      script: automation-pr-switch-matrix.sh\n",
    ".github/workflows/_partitioned-agent-stage.yml":
      "name: stage\nsteps:\n  - uses: $/.github/actions/run-automation-script\n    with:\n      script: stage-workflow-payload:pr-plan-stages\n",
    ".github/workflows/_execute-agent.yml":
      "name: exec\nsteps:\n  - uses: $/.github/actions/setup-agent-runner\n",
    ".github/workflows/run-checks.yml": "name: unrelated\n",
    ".github/scripts/automation-pr-review-state.mjs":
      'import "./review-base-trust.mjs";\nimport "./pr-git.mjs";\nexport const v = 1;\n',
    ".github/scripts/review-base-trust.mjs":
      'import "./automation-pr-review-caller.mjs";\nexport const t = 1;\n',
    ".github/scripts/automation-pr-review-caller.mjs": "export const c = 1;\n",
    ".github/scripts/pr-git.mjs": "export const g = 1;\n",
    ".github/scripts/automation-pr-switch-matrix.sh": "#!/bin/sh\n",
    ".github/scripts/automation-pr-review-ops.mjs": "export const o = 1;\n",
    ".github/scripts/stage-pr-payloads.mjs": "export const p = 1;\n",
    ".github/scripts/partitioned-leg-ops.mjs": "export const l = 1;\n",
    ".github/scripts/stage-security-coverage.mjs": "export const s = 1;\n",
    ".github/scripts/stage-workflow-payload.mjs": "export const w = 1;\n",
    ".github/actions/run-automation-core/action.yml": "name: core\n",
    ".github/actions/run-automation-core/cli.ts": "export const c = 1;\n",
    ".github/actions/run-automation-core/commands/adapters.ts": "export const a3 = 1;\n",
    ".github/actions/run-automation-core/commands/config.ts": "export const cf = 1;\n",
    ".github/actions/run-automation-core/commands/policy-classifier.ts": "export const pc = 1;\n",
    ".github/actions/run-automation-core/commands/pr-diff.ts":
      'import "./vendored-paths.ts";\nexport const d2 = 1;\n',
    ".github/actions/run-automation-core/commands/vendored-paths.ts": "export const vp = 1;\n",
    ".github/actions/run-automation-core/commands/pr-pipeline.ts": "export const p1 = 1;\n",
    ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts":
      "export const v3 = 1;\n",
    ".github/actions/run-automation-core/commands/pr-verdicts.ts":
      'import "./codex-security-finding.ts";\nexport const v7 = 1;\n',
    ".github/actions/run-automation-core/commands/codex-security-finding.ts":
      "export const cs = 1;\n",
    ".github/actions/run-automation-core/commands/unblock.ts": "export const u = 1;\n",
    ".github/actions/run-automation-script/action.yml": "name: run-script\n",
    ".github/actions/run-automation-script/dispatch.mjs": "export const d = 1;\n",
    ".github/actions/publish-pr-verdict/action.yml": "name: publish\n",
    ".github/actions/resolve-incremental-review/action.yml": "name: resolve-inc\n",
    ".github/actions/collect-pr-review-context/action.yml": "name: collect\n",
    ".github/actions/setup-agent-runner/action.yml":
      "name: setup-runner\nruns:\n  steps:\n    - uses: $/.github/actions/setup-pinned-node\n",
    ".github/actions/setup-pinned-node/action.yml": "name: pinned-node\n",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.ts":
      "export const r = 1;\n",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.test.ts":
      "export const testV = 1;\n",
    "packages/automation-core/src/capabilities/diff-partitioning/index.ts":
      "export const dp = 1;\n",
    "packages/automation-core/src/capabilities/merge-risk-classifier/index.ts":
      "export const mc = 1;\n",
    "packages/automation-core/src/capabilities/merge-risk-policy/index.ts":
      "export const mp = 1;\n",
    "packages/automation-core/src/capabilities/policy-cascade/index.ts": "export const pc2 = 1;\n",
    "packages/automation-core/src/shared/agent-execution/index.ts": "export const ae = 1;\n",
    "README.md": "docs v1\n",
  };
  for (const [rel, content] of Object.entries(baseFiles)) write(rel, content);

  const baseline = computeReviewContractDigest(tmp);
  assert.match(baseline, /^[0-9a-f]{64}$/u);
  assert.equal(computeReviewContractDigest(tmp), baseline);

  write(".github/workflows/run-checks.yml", "name: unrelated v2\n");
  write(".github/actions/run-automation-core/commands/unblock.ts", "export const u = 2;\n");
  write("README.md", "docs v2\n");
  write(
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.test.ts",
    "export const testV = 2;\n",
  );
  assert.equal(computeReviewContractDigest(tmp), baseline);

  for (const contractFile of [
    "package.json",
    "package-lock.json",
    "packages/automation-core/package.json",
    ".github/workflows/review-pull-request.yml",
    ".github/actions/publish-pr-verdict/action.yml",
    ".github/actions/collect-pr-review-context/action.yml",
    ".github/actions/setup-agent-runner/action.yml",
    ".github/actions/setup-pinned-node/action.yml",
    ".github/actions/run-automation-script/dispatch.mjs",
    ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts",
    ".github/actions/run-automation-core/commands/pr-diff.ts",
    ".github/actions/run-automation-core/commands/vendored-paths.ts",
    ".github/actions/run-automation-core/commands/codex-security-finding.ts",
    ".github/scripts/automation-pr-review-caller.mjs",
    ".github/scripts/automation-pr-switch-matrix.sh",
    ".github/scripts/pr-git.mjs",
    ".github/scripts/stage-security-coverage.mjs",
    ".github/scripts/stage-workflow-payload.mjs",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.ts",
    "packages/automation-core/src/capabilities/diff-partitioning/index.ts",
    "packages/automation-core/src/shared/agent-execution/index.ts",
  ]) {
    write(contractFile, `${baseFiles[contractFile]}# changed\n`);
    assert.notEqual(
      computeReviewContractDigest(tmp),
      baseline,
      `changing ${contractFile} must invalidate reviewContractDigest`,
    );
    write(contractFile, baseFiles[contractFile]);
  }

  fs.rmSync(path.join(tmp, ".github/workflows/_execute-agent.yml"));
  assert.throws(() => computeReviewContractDigest(tmp), /Missing review capability contract file/u);
});

test("resolveIncrementalReviewState discovers workflow_run runs, reuses real reduce-pr-verdicts changes-requested non-pass states, resets after invalid outputs or disabled security, and excludes Dependabot", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { executeCommandAsync } = await loadEsm(".github/actions/run-automation-core/cli.ts");
  const {
    buildCanonicalReviewWorkflowRef,
    buildReviewNonPassStateArtifactName,
    CODEX_BOT_USER_ID,
    CODEX_BOT_USER_LOGIN,
    RESOLVE_CONTEXT_CHECK_NAME,
    REVIEW_CALLER_PATH,
  } = await loadEsm("packages/automation-core/src/index.ts");
  const { DEFAULT_WORKFLOWS_REPOSITORY } = await loadEsm(
    ".github/scripts/automation-pr-review-caller.mjs",
  );
  const canonicalReviewRef = buildCanonicalReviewWorkflowRef(DEFAULT_WORKFLOWS_REPOSITORY);

  const tmp = makeTemporaryDirectory("inc-workflow-run-");
  const originDir = path.join(tmp, "origin.git");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(originDir);
  fs.mkdirSync(repoDir);
  git(originDir, "init", "--bare", "--quiet");
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  git(repoDir, "remote", "add", "origin", originDir);
  const baseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]: `jobs:\n  review:\n    uses: ${canonicalReviewRef}\n`,
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
  });
  git(repoDir, "push", "--quiet", "origin", "main");
  git(repoDir, "checkout", "--quiet", "-b", "feat/multi");
  const round1Head = commitFiles(repoDir, {
    "src/a.ts": "export const a = 2;\n",
    "src/b.ts": "export const b = 2;\n",
  });
  const round2Head = commitFiles(repoDir, {
    "src/b.ts": "export const b = 3;\n",
  });
  git(repoDir, "checkout", "--quiet", "-b", "feat/docs-followup", round1Head);
  const round2DocsHead = commitFiles(repoDir, {
    "README.md": "# docs update\n",
  });
  git(repoDir, "checkout", "--quiet", "feat/multi");

  const hashA = "1".repeat(64);
  const hashB1 = "2".repeat(64);
  const hashB2 = "3".repeat(64);
  const repository = { full_name: "melodic-software/demo" };
  const incCfg = JSON.stringify({
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });

  const makeContextDir = (hashB, headSha) => {
    const dir = fs.mkdtempSync(path.join(tmp, "ctx-"));
    const partsDir = fs.mkdtempSync(path.join(tmp, "parts-"));
    fs.mkdirSync(path.join(partsDir, "01"), { recursive: true });
    fs.mkdirSync(path.join(partsDir, "02"), { recursive: true });
    writeStagedPrompts(dir);
    fs.writeFileSync(
      path.join(dir, "partition-summary.json"),
      JSON.stringify({
        schema_version: 1,
        pr_number: 77,
        head_sha: headSha,
        tier: 2,
        coverage_mode: "partitioned",
        partition_count: 2,
        unseen_files: [],
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            contentHash: hashA,
            requiredFilesReviewed: ["src/a.ts"],
          },
          {
            id: "02",
            partitionId: "partition-02",
            contentHash: hashB,
            requiredFilesReviewed: ["src/b.ts"],
          },
        ],
      }),
    );
    return { dir, partsDir };
  };

  const baseHistory = {
    repository: {
      pullRequest: { headRefName: "feat/multi", baseRefName: "main", baseChanges: { nodes: [] } },
      pullRequests: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { number: 77, baseRefName: "main", isCrossRepository: false, baseChanges: { nodes: [] } },
        ],
      },
    },
  };

  const r1Ctx = makeContextDir(hashB1, round1Head);
  const r1Out = {};
  await resolveIncrementalReviewState({
    github: {
      graphql: async () => baseHistory,
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [] } }),
          listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
        },
      },
    },
    context: { eventName: "workflow_run", repo: { owner: "melodic-software", repo: "demo" } },
    core: { setOutput: (k, v) => (r1Out[k] = v), info: () => {} },
    env: {
      GITHUB_WORKSPACE: repoDir,
      PR_NUMBER: "77",
      HEAD_SHA: round1Head,
      BASE_SHA: baseSha,
      BASE_REF: "main",
      MERGE_BASE: baseSha,
      GITHUB_RUN_ID: "5001",
      EVENT_NAME: "workflow_run",
      DEPENDABOT_TIER: "not-dependabot",
      MERGE_RISK_TIER: "low",
      CODE_INCREMENTAL_CONFIG: incCfg,
      SEC_INCREMENTAL_CONFIG: incCfg,
      PARTITION_MATRIX: JSON.stringify({
        partition: [
          { id: "01", partition_id: "partition-01" },
          { id: "02", partition_id: "partition-02" },
        ],
      }),
      CONTEXT_DIR: r1Ctx.dir,
      PARTITIONS_OUT_DIR: r1Ctx.partsDir,
    },
  });

  const buildRealNonPassState = async (
    p1FilesReviewed,
    p2Verdict,
    p2Findings,
    { securityClaudeDisabled = false, includeSecurityOutputs = true, extraPayload = {} } = {},
  ) => {
    const outDir = fs.mkdtempSync(path.join(tmp, "out-"));
    const stateFile = path.join(outDir, "review-state.json");
    fs.writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p01-primary-1.json"),
      JSON.stringify({
        head_sha: round1Head,
        coverage_mode: "partitioned",
        files_reviewed: p1FilesReviewed,
        verdict: "pass",
        findings: [],
        summary: "p1 ok",
      }),
    );
    fs.writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p02-primary-1.json"),
      JSON.stringify({
        head_sha: round1Head,
        coverage_mode: "partitioned",
        files_reviewed: ["src/b.ts"],
        verdict: p2Verdict,
        findings: p2Findings,
        summary: "p2 result",
      }),
    );
    if (includeSecurityOutputs) {
      for (const [id, file] of [
        ["01", "src/a.ts"],
        ["02", "src/b.ts"],
      ]) {
        fs.writeFileSync(
          path.join(outDir, `automation-structured-output-security-review-p${id}-primary-1.json`),
          JSON.stringify({
            head_sha: round1Head,
            coverage_mode: "partitioned",
            files_reviewed: [file],
            verdict: "pass",
            findings: [],
            summary: "sec ok",
          }),
        );
      }
    }
    const reduced = JSON.parse(
      (
        await executeCommandAsync({
          command: "reduce-pr-verdicts",
          workspaceDir: REPO_ROOT,
          payload: {
            repository: repository.full_name,
            prNumber: 77,
            headSha: round1Head,
            baseRef: "main",
            runId: 5001,
            runAttempt: "1",
            mergeRiskTier: "low",
            ctxResult: "success",
            stage: "all",
            runCodeReview: true,
            runSecurityReview: true,
            securityClaudeDisabled,
            runSpecVerify: false,
            specEnabled: false,
            specSkip: true,
            partitionSummaryFile: path.join(r1Ctx.dir, "partition-summary.json"),
            incrementalPlanFile: path.join(r1Ctx.dir, "incremental-plan.json"),
            reviewStateOutFile: stateFile,
            structuredOutputsDir: outDir,
            ...extraPayload,
          },
        })
      ).outputs["result-json"],
    );
    return { reduced, state: JSON.parse(fs.readFileSync(stateFile, "utf8")) };
  };

  const { reduced: r1Reduced, state: r1NonPassState } = await buildRealNonPassState(
    ["src/a.ts"],
    "changes-requested",
    [{ severity: "error", path: "src/b.ts", line: 1, message: "Fix b" }],
  );
  assert.equal(r1Reduced.pipelineOutcome, "fail");
  assert.equal(r1Reduced.codeVerdict, "changes-requested");
  assert.equal(r1NonPassState.security_reviewed_separately, true);
  assert.equal(r1NonPassState.code_review.verdict, "changes-requested");
  assert.equal(r1NonPassState.code_review.partitions[0].verdict, "pass");
  assert.equal(r1NonPassState.code_review.partitions[1].verdict, "changes-requested");

  const otherPrRuns = Array.from({ length: 20 }, (_, idx) => ({
    id: 6000 + idx,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    event: "workflow_run",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: baseSha,
    display_title: `PR review ${String(idx).padStart(40, "c")}`,
    repository,
    head_repository: repository,
    pull_requests: [],
    referenced_workflows: [{ path: canonicalReviewRef }],
  }));
  const ownNonPassRun = {
    id: 5001,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    event: "workflow_run",
    status: "completed",
    conclusion: "failure",
    head_branch: "main",
    head_sha: baseSha,
    display_title: `PR review ${round1Head}`,
    repository,
    head_repository: repository,
    pull_requests: [],
    referenced_workflows: [{ path: canonicalReviewRef }],
  };

  const runRound2WithState = async (priorState, extraEnv = {}, targetHeadSha = round2Head) => {
    const scopedQueries = [];
    const artifactLookups = [];
    const checkQueries = [];
    const r2Ctx = makeContextDir(hashB2, targetHeadSha);
    const r2Out = {};
    await resolveIncrementalReviewState({
      github: {
        graphql: async () => baseHistory,
        rest: {
          actions: {
            listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [] } }),
            listWorkflowRuns: async (q) => {
              scopedQueries.push(q);
              return {
                data: {
                  workflow_runs: q.event === "workflow_run" ? [...otherPrRuns, ownNonPassRun] : [],
                },
              };
            },
            listWorkflowRunArtifacts: async ({ run_id }) => {
              artifactLookups.push(run_id);
              return {
                data: {
                  artifacts: [
                    {
                      id: 901,
                      name: buildReviewNonPassStateArtifactName(77, 5001, 1),
                      expired: false,
                    },
                  ],
                },
              };
            },
            downloadArtifact: async () => ({
              data: zipOf("review-state.json", JSON.stringify(priorState), 8),
            }),
          },
          checks: {
            listForRef: async (q) => {
              checkQueries.push(q);
              return {
                data: {
                  check_runs: [
                    {
                      name: RESOLVE_CONTEXT_CHECK_NAME,
                      status: "completed",
                      conclusion: "success",
                      head_sha: baseSha,
                      details_url:
                        "https://github.com/melodic-software/demo/actions/runs/5001/job/1",
                      app: { slug: "github-actions" },
                    },
                  ],
                },
              };
            },
          },
        },
      },
      context: { eventName: "workflow_run", repo: { owner: "melodic-software", repo: "demo" } },
      core: { setOutput: (k, v) => (r2Out[k] = v), info: () => {} },
      env: {
        GITHUB_WORKSPACE: repoDir,
        PR_NUMBER: "77",
        HEAD_SHA: targetHeadSha,
        BASE_SHA: baseSha,
        BASE_REF: "main",
        MERGE_BASE: baseSha,
        GITHUB_RUN_ID: "6100",
        EVENT_NAME: "workflow_run",
        DEPENDABOT_TIER: "not-dependabot",
        MERGE_RISK_TIER: "low",
        CODE_INCREMENTAL_CONFIG: incCfg,
        SEC_INCREMENTAL_CONFIG: incCfg,
        PARTITION_MATRIX: JSON.stringify({
          partition: [
            { id: "01", partition_id: "partition-01" },
            { id: "02", partition_id: "partition-02" },
          ],
        }),
        CONTEXT_DIR: r2Ctx.dir,
        PARTITIONS_OUT_DIR: r2Ctx.partsDir,
        ...extraEnv,
      },
    });
    return { scopedQueries, artifactLookups, checkQueries, r2Ctx, r2Out };
  };

  const r2 = await runRound2WithState(r1NonPassState);
  const wfRunQuery = r2.scopedQueries.find((q) => q.event === "workflow_run");
  assert.ok(wfRunQuery);
  assert.equal(wfRunQuery.workflow_id, "on-pull-request-review.yml");
  assert.equal(wfRunQuery.branch, "main");
  assert.equal(wfRunQuery.per_page, 100);
  assert.deepEqual(r2.artifactLookups, [5001]);
  assert.equal(r2.checkQueries[0]?.check_name, RESOLVE_CONTEXT_CHECK_NAME);
  assert.equal(r2.checkQueries[0]?.filter, "all");

  assert.equal(r2.r2Out["review-round"], "2");
  assert.equal(r2.r2Out["code-carried-forward"], "false");
  assert.equal(r2.r2Out["security-carried-forward"], "false");
  assert.deepEqual(
    JSON.parse(r2.r2Out["code-partition-matrix"]).partition.map((p) => p.partition_id),
    ["partition-02"],
  );
  const stagedFindings = JSON.parse(
    fs.readFileSync(path.join(r2.r2Ctx.partsDir, "02", "prior-findings.json"), "utf8"),
  );
  assert.equal(stagedFindings.findings.length, 1);
  assert.equal(stagedFindings.findings[0].message, "Fix b");

  const { reduced: invalidReduced, state: invalidPartitionState } = await buildRealNonPassState(
    [],
    "pass",
    [],
  );
  assert.equal(invalidReduced.pipelineOutcome, "fail");
  assert.equal(invalidPartitionState.code_review.partitions[0].verdict, "fail");
  const r2AfterInvalid = await runRound2WithState(invalidPartitionState);
  assert.equal(r2AfterInvalid.r2Out["review-round"], "1");
  assert.deepEqual(
    JSON.parse(r2AfterInvalid.r2Out["code-partition-matrix"]).partition.map((p) => p.partition_id),
    ["partition-01", "partition-02"],
  );
  for (const partDir of ["01", "02"]) {
    assert.equal(
      fs.existsSync(path.join(r2AfterInvalid.r2Ctx.partsDir, partDir, "delta.diff")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(r2AfterInvalid.r2Ctx.partsDir, partDir, "prior-findings.json")),
      false,
    );
  }

  const secFailState = {
    ...r1NonPassState,
    code_review: {
      ...r1NonPassState.code_review,
      verdict: "pass",
      findings_count: 0,
      partitions: r1NonPassState.code_review.partitions.map((part) => ({
        ...part,
        verdict: "pass",
        findings: [],
      })),
    },
    security_review: {
      ...r1NonPassState.security_review,
      verdict: "fail",
      findings_count: 1,
    },
  };
  for (const skipEnv of [
    { SEC_CLAUDE_DISABLED: "true" },
    { SEC_REVIEW_SKIP_REASON: "docs-only-low-risk" },
  ]) {
    const r2WithSecSkipped = await runRound2WithState(secFailState, skipEnv);
    assert.equal(r2WithSecSkipped.r2Out["review-round"], "1");
    assert.equal(r2WithSecSkipped.r2Out["code-carried-forward"], "false");
    assert.deepEqual(
      JSON.parse(r2WithSecSkipped.r2Out["code-partition-matrix"]).partition.map(
        (p) => p.partition_id,
      ),
      ["partition-01", "partition-02"],
    );
  }

  const { state: consecutiveSecDisabledState } = await buildRealNonPassState(
    ["src/a.ts"],
    "changes-requested",
    [{ severity: "error", path: "src/b.ts", line: 1, message: "Fix b" }],
    { securityClaudeDisabled: true, includeSecurityOutputs: false },
  );
  assert.equal(consecutiveSecDisabledState.security_reviewed_separately, false);
  const r2ConsecutiveDisabled = await runRound2WithState(consecutiveSecDisabledState, {
    SEC_CLAUDE_DISABLED: "true",
  });
  assert.equal(r2ConsecutiveDisabled.r2Out["review-round"], "2");
  assert.deepEqual(
    JSON.parse(r2ConsecutiveDisabled.r2Out["code-partition-matrix"]).partition.map(
      (p) => p.partition_id,
    ),
    ["partition-02"],
  );

  const codexResolvedWithFindingsComment = {
    id: 1,
    user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
    updated_at: "2026-12-27T00:00:00Z",
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({
      code_review: null,
      security_review: {
        commit_sha: round1Head,
        status: "completed",
        has_any_findings: true,
        has_unresolved_findings: false,
      },
    })} -->`,
  };
  const { reduced: codexSecReduced, state: codexSecHeldState } = await buildRealNonPassState(
    ["src/a.ts"],
    "pass",
    [],
    {
      includeSecurityOutputs: false,
      extraPayload: {
        securitySensitive: false,
        codexFallback: {
          comments: [codexResolvedWithFindingsComment],
          securityLegOutcomes: [
            {
              leg: "primary",
              result: "failure",
              failureClass: "rate-limit",
              laneClass: "rate-limit",
              handoff: true,
            },
            {
              leg: "fallback",
              result: "failure",
              failureClass: "rate-limit",
              laneClass: "rate-limit",
            },
          ],
          securityPartitionFailureClasses: {
            "partition-01": "rate-limit",
            "partition-02": "rate-limit",
          },
          securityFindingOnHead: false,
          sameRepo: true,
        },
      },
    },
  );
  assert.equal(codexSecReduced.securityVerdict, "pass");
  assert.equal(codexSecReduced.securityFindingsCount, null);
  assert.equal(codexSecHeldState.security_review.findings_count, null);
  const r2DocsAfterCodexUnknown = await runRound2WithState(codexSecHeldState, {}, round2DocsHead);
  assert.equal(r2DocsAfterCodexUnknown.r2Out["security-carried-forward"], "false");

  let depCalled = false;
  const depCtx = makeContextDir(hashB2, round2Head);
  const depOut = {};
  await resolveIncrementalReviewState({
    github: {
      graphql: async () => {
        depCalled = true;
        return baseHistory;
      },
      rest: {
        actions: {
          listWorkflowRuns: async () => {
            depCalled = true;
            return { data: { workflow_runs: [] } };
          },
        },
      },
    },
    context: { eventName: "workflow_run", repo: { owner: "melodic-software", repo: "demo" } },
    core: { setOutput: (k, v) => (depOut[k] = v), info: () => {} },
    env: {
      GITHUB_WORKSPACE: repoDir,
      PR_NUMBER: "77",
      HEAD_SHA: round2Head,
      BASE_SHA: baseSha,
      BASE_REF: "main",
      MERGE_BASE: baseSha,
      GITHUB_RUN_ID: "6200",
      EVENT_NAME: "workflow_run",
      DEPENDABOT_TIER: "review",
      MERGE_RISK_TIER: "low",
      CODE_INCREMENTAL_CONFIG: incCfg,
      SEC_INCREMENTAL_CONFIG: incCfg,
      PARTITION_MATRIX: JSON.stringify({
        partition: [
          { id: "01", partition_id: "partition-01" },
          { id: "02", partition_id: "partition-02" },
        ],
      }),
      CONTEXT_DIR: depCtx.dir,
      PARTITIONS_OUT_DIR: depCtx.partsDir,
    },
  });
  assert.equal(depCalled, false);
  assert.equal(depOut["review-round"], "1");
  assert.equal(depOut["code-carried-forward"], "false");
  assert.equal(depOut["security-carried-forward"], "false");
});

test("publish-pr-verdict separates pass-only review-state upload from non-pass review-state upload", () => {
  const verdictAction = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/actions/publish-pr-verdict/action.yml"), "utf8"),
  );
  const steps = verdictAction.runs.steps;
  const stateUploadStep = steps.find((s) => s.name === "Upload review state artifact");
  const nonPassUploadStep = steps.find((s) => s.name === "Upload non-pass review state artifact");
  assert.ok(stateUploadStep);
  assert.ok(nonPassUploadStep);
  assert.match(stateUploadStep.with.name, /^automation-review-state-/u);
  assert.match(nonPassUploadStep.with.name, /^automation-review-nonpass-state-/u);

  for (const [outcome, expectState, expectNonPass] of [
    ["pass", true, false],
    ["fail", false, true],
    ["hold", false, true],
    ["", false, false],
  ]) {
    const ctx = {
      inputs: { "mint-skip-status": "" },
      steps: {
        reduce: { outcome: "success" },
        publish: { outputs: { "pipeline-outcome": outcome } },
      },
    };
    assert.equal(
      evaluate(stateUploadStep.if, ctx),
      expectState,
      `Upload review state artifact on outcome=${outcome}`,
    );
    assert.equal(
      evaluate(nonPassUploadStep.if, ctx),
      expectNonPass,
      `Upload non-pass review state artifact on outcome=${outcome}`,
    );
  }

  for (const step of [stateUploadStep, nonPassUploadStep]) {
    assert.equal(
      evaluate(step.if, {
        inputs: { "mint-skip-status": "skipped-pr-closed" },
        steps: {
          reduce: { outcome: "success" },
          publish: { outputs: { "pipeline-outcome": "fail" } },
        },
      }),
      false,
      `${step.name} must skip when mint-skip-status is set`,
    );
  }

  assert.equal(
    evaluate(nonPassUploadStep.if, {
      inputs: { "mint-skip-status": "" },
      steps: {
        reduce: { outcome: "failure" },
        publish: { outputs: { "pipeline-outcome": "fail" } },
      },
    }),
    false,
    "Upload non-pass review state artifact must skip when reduce did not succeed",
  );
});
