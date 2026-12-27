"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { commitFiles, git } = require("./git-fixtures.cjs");
const { writeStagedPrompts } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

test("computeReviewPolicyDigest invalidates on any policy, prompt, schema, threat-model, workflow SHA, or merge_base change", async () => {
  const { computeReviewPolicyDigest } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const base = {
    codeStageConfig: { enabled: true },
    securityStageConfig: { enabled: true },
    codePrompt: "code prompt v1",
    securityPrompt: "sec prompt v1",
    codeSchema: '{"type":"object"}',
    securitySchema: '{"type":"object"}',
    ownerThreatModel: "threat model v1",
    policyContext: "policy context v1",
    reviewCriteria: "review criteria v1",
    ciWorkflowsSha: "a".repeat(40),
    mergeBase: "b".repeat(40),
  };
  const baseline = computeReviewPolicyDigest(base);
  assert.match(baseline, /^[0-9a-f]{64}$/u);
  assert.equal(computeReviewPolicyDigest({ ...base }), baseline);

  for (const [key, val] of [
    ["codeStageConfig", { enabled: false }],
    ["securityStageConfig", { enabled: false }],
    ["codePrompt", "code prompt v2"],
    ["securityPrompt", "sec prompt v2"],
    ["codeSchema", '{"type":"object","additionalProperties":false}'],
    ["securitySchema", '{"type":"object","additionalProperties":false}'],
    ["ownerThreatModel", "threat model v2"],
    ["policyContext", "policy context v2"],
    ["reviewCriteria", "review criteria v2"],
    ["ciWorkflowsSha", "c".repeat(40)],
    ["mergeBase", "d".repeat(40)],
  ]) {
    assert.notEqual(
      computeReviewPolicyDigest({ ...base, [key]: val }),
      baseline,
      `changing ${key} must change policy_digest`,
    );
  }
});

test("extractReviewStateFromZipBuffer decodes valid zip entries and rejects corrupt archives", async () => {
  const { extractReviewStateFromZipBuffer } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const payload = { schema_version: 1, pr_number: 42 };
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  assert.deepEqual(extractReviewStateFromZipBuffer(zipOf("review-state.json", raw, 8)), payload);
  assert.deepEqual(extractReviewStateFromZipBuffer(zipOf("review-state.json", raw)), payload);
  assert.throws(
    () => extractReviewStateFromZipBuffer(zipOf("other.json", raw, 8)),
    /review-state\.json not found/u,
  );
  assert.throws(() => extractReviewStateFromZipBuffer(Buffer.from("not-a-zip")), /EOCD/u);
});

test("resolveIncrementalReviewState verifies prior run, carries forward security on doc delta, and caches unchanged code partitions", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { executeCommandAsync } = await loadEsm(".github/actions/run-automation-core/cli.ts");
  const { CANONICAL_REVIEW_WORKFLOW_REF, REVIEW_CALLER_PATH } = await loadEsm(
    "packages/automation-core/src/index.ts",
  );
  const tmp = makeTemporaryDirectory("inc-review-e2e-");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir);
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  const baseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]:
      "jobs:\n  review:\n    uses: melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main\n",
    "src/app.ts": "export const x = 1;\n",
    "docs/guide.md": "# Guide\n",
  });

  git(repoDir, "checkout", "--quiet", "-b", "feat/demo");
  const round1Head = commitFiles(repoDir, { "src/app.ts": "export const x = 2;\n" });

  const ctxDir1 = path.join(tmp, "ctx-r1");
  fs.mkdirSync(ctxDir1, { recursive: true });
  writeStagedPrompts(ctxDir1);
  const hashP1 = "1".repeat(64);
  const hashP2 = "2".repeat(64);
  const summaryR1 = {
    schema_version: 1,
    pr_number: 77,
    head_sha: round1Head,
    tier: 1,
    coverage_mode: "full",
    partition_count: 1,
    unseen_files: [],
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        contentHash: hashP1,
        requiredFilesReviewed: ["src/app.ts"],
      },
    ],
  };
  fs.writeFileSync(path.join(ctxDir1, "partition-summary.json"), JSON.stringify(summaryR1));
  fs.writeFileSync(path.join(ctxDir1, "owner-threat-model.md"), "Owner threat model\n");
  fs.writeFileSync(path.join(ctxDir1, "org-review.md"), "Criteria\n");

  const r1Outputs = {};
  const incCfg = JSON.stringify({
    enabled: true,
    partitionCache: true,
    carryForwardSecurityOnNonSensitiveDelta: true,
    allowTestOnlyDelta: false,
    followUpMode: "delta-focused",
    convergeAfterRound: 2,
  });
  await resolveIncrementalReviewState({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: { workflow_runs: [] },
          }),
        },
      },
    },
    context: {
      eventName: "pull_request",
      repo: { owner: "melodic-software", repo: "demo" },
    },
    core: { setOutput: (k, v) => (r1Outputs[k] = v), info: () => {} },
    env: {
      GITHUB_WORKSPACE: repoDir,
      PR_NUMBER: "77",
      HEAD_SHA: round1Head,
      BASE_SHA: baseSha,
      BASE_REF: "main",
      MERGE_BASE: baseSha,
      GITHUB_RUN_ID: "5001",
      EVENT_NAME: "pull_request",
      DEPENDABOT_TIER: "not-dependabot",
      MERGE_RISK_TIER: "low",
      CODE_INCREMENTAL_CONFIG: incCfg,
      SEC_INCREMENTAL_CONFIG: incCfg,
      PARTITION_MATRIX: JSON.stringify({
        partition: [{ id: "01", partition_id: "partition-01", artifact: "a" }],
      }),
      CONTEXT_DIR: ctxDir1,
      CI_WORKFLOWS_SHA: "e".repeat(40),
    },
  });
  assert.equal(r1Outputs["review-round"], "1");
  assert.equal(r1Outputs["security-carried-forward"], "false");

  const r1StateFile = path.join(tmp, "r1-review-state.json");
  const outDir1 = path.join(tmp, "r1-out");
  fs.mkdirSync(outDir1, { recursive: true });
  for (const stage of ["code-review", "security-review"]) {
    fs.writeFileSync(
      path.join(outDir1, `automation-structured-output-${stage}-p01-primary-1.json`),
      JSON.stringify({
        head_sha: round1Head,
        coverage_mode: "full",
        files_reviewed: ["src/app.ts"],
        verdict: "pass",
        findings: [],
        summary: "clean",
      }),
    );
  }
  const reducedR1 = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: REPO_ROOT,
    payload: {
      repository: "melodic-software/demo",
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
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      partitionSummaryFile: path.join(ctxDir1, "partition-summary.json"),
      incrementalPlanFile: path.join(ctxDir1, "incremental-plan.json"),
      reviewStateOutFile: r1StateFile,
      structuredOutputsDir: outDir1,
    },
  });
  assert.equal(JSON.parse(reducedR1.outputs["result-json"]).pipelineOutcome, "pass");
  const r1StateRaw = fs.readFileSync(r1StateFile);
  const r1Zip = zipOf("review-state.json", r1StateRaw, 8);

  const round2Head = commitFiles(repoDir, { "docs/guide.md": "# Guide\nUpdated docs\n" });

  const ctxDir2 = path.join(tmp, "ctx-r2");
  const partDir2 = path.join(tmp, "parts-r2");
  fs.mkdirSync(path.join(partDir2, "01"), { recursive: true });
  fs.mkdirSync(path.join(partDir2, "02"), { recursive: true });
  fs.mkdirSync(ctxDir2, { recursive: true });
  writeStagedPrompts(ctxDir2);
  fs.writeFileSync(path.join(ctxDir2, "owner-threat-model.md"), "Owner threat model\n");
  for (const dir of [ctxDir2, partDir2]) {
    fs.writeFileSync(path.join(dir, "org-review.md"), "Criteria\n");
    fs.writeFileSync(path.join(dir, "glossary.md"), "Terms\n");
  }
  fs.writeFileSync(
    path.join(ctxDir2, "partition-summary.json"),
    JSON.stringify({
      schema_version: 1,
      pr_number: 77,
      head_sha: round2Head,
      tier: 2,
      coverage_mode: "partitioned",
      partition_count: 2,
      partitions: [
        {
          id: "01",
          partitionId: "partition-01",
          contentHash: hashP1,
          requiredFilesReviewed: ["src/app.ts"],
        },
        {
          id: "02",
          partitionId: "partition-02",
          contentHash: hashP2,
          requiredFilesReviewed: ["docs/guide.md"],
        },
      ],
    }),
  );

  const r2Outputs = {};
  await resolveIncrementalReviewState({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 5001,
                  run_attempt: 1,
                  path: REVIEW_CALLER_PATH,
                  event: "pull_request",
                  status: "completed",
                  conclusion: "success",
                  head_sha: round1Head,
                  repository: { full_name: "melodic-software/demo" },
                  head_repository: { full_name: "melodic-software/demo" },
                  pull_requests: [{ number: 77 }],
                  referenced_workflows: [{ path: CANONICAL_REVIEW_WORKFLOW_REF }],
                },
              ],
            },
          }),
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
          downloadArtifact: async () => ({ data: r1Zip }),
        },
        checks: {
          listForRef: async () => ({
            data: {
              check_runs: [
                {
                  status: "completed",
                  conclusion: "success",
                  head_sha: round1Head,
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
      eventName: "pull_request",
      repo: { owner: "melodic-software", repo: "demo" },
    },
    core: {
      setOutput: (k, v) => {
        r2Outputs[k] = v;
      },
      info: () => {},
    },
    env: {
      GITHUB_WORKSPACE: repoDir,
      PR_NUMBER: "77",
      HEAD_SHA: round2Head,
      BASE_SHA: baseSha,
      BASE_REF: "main",
      MERGE_BASE: baseSha,
      GITHUB_RUN_ID: "5002",
      EVENT_NAME: "pull_request",
      DEPENDABOT_TIER: "not-dependabot",
      MERGE_RISK_TIER: "low",
      CODE_INCREMENTAL_CONFIG: incCfg,
      SEC_INCREMENTAL_CONFIG: incCfg,
      PARTITION_MATRIX: JSON.stringify({
        partition: [
          { id: "01", partition_id: "partition-01", artifact: "p" },
          { id: "02", partition_id: "partition-02", artifact: "p" },
        ],
      }),
      CONTEXT_DIR: ctxDir2,
      PARTITIONS_OUT_DIR: partDir2,
      CI_WORKFLOWS_SHA: "e".repeat(40),
    },
  });

  assert.equal(r2Outputs["review-round"], "2");
  assert.equal(r2Outputs["security-carried-forward"], "true");
  assert.equal(
    r2Outputs["security-carried-forward-provenance"],
    `carried-forward:${round1Head.slice(0, 12)}`,
  );
  assert.equal(r2Outputs["code-carried-forward"], "false");
  const filteredMatrix = JSON.parse(r2Outputs["code-partition-matrix"]);
  assert.deepEqual(
    filteredMatrix.partition.map((p) => p.partition_id),
    ["partition-02"],
  );
  assert.equal(fs.existsSync(path.join(partDir2, "02", "delta.diff")), true);
  assert.equal(fs.existsSync(path.join(partDir2, "02", "prior-findings.json")), true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(partDir2, "02", "prior-findings.json"), "utf8"))
      .follow_up_mode,
    "blocking-only",
  );
  for (const dir of [ctxDir2, partDir2]) {
    assert.equal(fs.readFileSync(path.join(dir, "org-review.md"), "utf8"), "Criteria\n");
    assert.equal(fs.readFileSync(path.join(dir, "glossary.md"), "utf8"), "Terms\n");
  }

  const outDir2 = path.join(tmp, "r2-out");
  fs.mkdirSync(outDir2, { recursive: true });
  fs.writeFileSync(
    path.join(outDir2, "automation-structured-output-code-review-p02-primary-1.json"),
    JSON.stringify({
      head_sha: round2Head,
      coverage_mode: "partitioned",
      files_reviewed: ["docs/guide.md"],
      verdict: "pass",
      findings: [],
      summary: "docs verified",
    }),
  );
  const r2StateFile = path.join(tmp, "r2-review-state.json");
  const reducedR2 = JSON.parse(
    (
      await executeCommandAsync({
        command: "reduce-pr-verdicts",
        workspaceDir: REPO_ROOT,
        payload: {
          repository: "melodic-software/demo",
          prNumber: 77,
          headSha: round2Head,
          baseRef: "main",
          runId: 5002,
          runAttempt: "1",
          mergeRiskTier: "low",
          ctxResult: "success",
          stage: "all",
          runCodeReview: true,
          runSecurityReview: false,
          runSpecVerify: false,
          specEnabled: false,
          specSkip: true,
          partitionSummaryFile: path.join(ctxDir2, "partition-summary.json"),
          incrementalPlanFile: path.join(ctxDir2, "incremental-plan.json"),
          reviewStateOutFile: r2StateFile,
          structuredOutputsDir: outDir2,
        },
      })
    ).outputs["result-json"],
  );
  assert.equal(reducedR2.pipelineOutcome, "pass");
  assert.equal(reducedR2.codeVerdict, "pass");
  assert.equal(reducedR2.securityVerdict, "pass");
  assert.equal(reducedR2.securityFindingsCount, 0);
  assert.equal(reducedR2.securityProvenance, `carried-forward:${round1Head.slice(0, 12)}`);
  const savedR2 = JSON.parse(fs.readFileSync(r2StateFile, "utf8"));
  assert.equal(savedR2.origin_security_reviewed_sha, round1Head);
  assert.equal(savedR2.round, 2);
});

test("fetchPrMetadataAndThreads enforces zero-magic-ID Dependabot pull_request_target guard", async () => {
  const { fetchPrMetadataAndThreads } = await loadEsm(
    ".github/scripts/automation-pr-review-ops.mjs",
  );
  const { DEPENDABOT_USER_ID, BOT_ACTORS } = await loadEsm(
    "packages/automation-core/src/shared/code-hosting/index.ts",
  );
  const tmp = makeTemporaryDirectory("prt-guard-");

  const makeMock = (prData, eventName = "pull_request_target", sender = null) =>
    fetchPrMetadataAndThreads({
      github: {
        rest: {
          pulls: {
            get: async () => ({ data: prData }),
            listCommits: async () => ({ data: [] }),
          },
        },
        paginate: async () => [],
        graphql: async () => ({
          repository: { pullRequest: {}, pullRequests: {} },
        }),
      },
      context: {
        eventName,
        repo: { owner: "melodic-software", repo: "demo" },
        payload: sender ? { sender } : {},
      },
      core: { setOutput: () => {}, info: () => {}, warning: () => {} },
      env: {
        PR_NUMBER: "5",
        HEAD_SHA: "a".repeat(40),
        RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY_ID: "42",
        META_FILE: path.join(tmp, "meta.json"),
        THREADS_FILE: path.join(tmp, "threads.json"),
        DEPENDABOT_FILE: path.join(tmp, "dep.json"),
      },
    });

  const validPr = {
    user: { id: DEPENDABOT_USER_ID, login: BOT_ACTORS.DEPENDABOT.login },
    base: {
      ref: "main",
      sha: "1".repeat(40),
      repo: {
        full_name: "melodic-software/demo",
        id: 42,
        default_branch: "main",
      },
    },
    head: {
      ref: "dependabot/npm/a",
      repo: { full_name: "melodic-software/demo", id: 42 },
    },
    commits: 0,
  };
  await makeMock(validPr, "pull_request_target", {
    id: DEPENDABOT_USER_ID,
    login: BOT_ACTORS.DEPENDABOT.login,
  });

  await assert.rejects(
    () =>
      makeMock(
        {
          ...validPr,
          user: { id: 999999, login: BOT_ACTORS.DEPENDABOT.login },
        },
        "pull_request_target",
      ),
    /DEPENDABOT_USER_ID/u,
  );
  await assert.rejects(
    () =>
      makeMock(
        {
          ...validPr,
          base: { ...validPr.base, ref: "release/v1" },
        },
        "pull_request_target",
      ),
    /default_branch/u,
  );
});

test("zero-trust review workflows enforce cache-mode: none and never use actions/cache", () => {
  for (const rel of [
    ".github/workflows/_resolve-pr-context.yml",
    ".github/workflows/review-pull-request.yml",
    ".github/workflows/_partitioned-agent-stage.yml",
    ".github/actions/publish-pr-verdict/action.yml",
    ".github/actions/resolve-incremental-review/action.yml",
  ]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.doesNotMatch(raw, /actions\/cache/u, `${rel} must never use actions/cache`);
    if (rel.startsWith(".github/workflows/")) {
      const lines = raw.split(/\r?\n/u).length;
      assert.ok(lines <= 500, `${rel} is ${lines} lines (max 500)`);
      const doc = parseWorkflow(raw);
      for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
        if (!job.uses) {
          assert.equal(job["cache-mode"], "none", `${rel}#${jobId} must keep cache-mode: none`);
        }
      }
    }
  }
});

test("resolveIncrementalReviewState binds policy_digest to resolved stage configs, overrides, the staged prompts, and the staged policy files", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const tmp = makeTemporaryDirectory("inc-policy-binding-");
  const contextDir = path.join(tmp, "context");
  fs.mkdirSync(contextDir, { recursive: true });
  writeStagedPrompts(contextDir);
  fs.writeFileSync(
    path.join(contextDir, "partition-summary.json"),
    JSON.stringify({ tier: 1, partitions: [] }),
  );

  const runDigest = async (extraEnv = {}) => {
    const outputs = {};
    await resolveIncrementalReviewState({
      github: { rest: { actions: {} } },
      context: {
        repo: { owner: "acme", repo: "demo" },
        eventName: "pull_request",
      },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        info: () => {},
        warning: () => {},
      },
      env: {
        GITHUB_WORKSPACE: tmp,
        CONTEXT_DIR: contextDir,
        PR_NUMBER: "42",
        HEAD_SHA: "b".repeat(40),
        BASE_SHA: "a".repeat(40),
        MERGE_BASE: "a".repeat(40),
        BASE_REF: "main",
        CI_WORKFLOWS_SHA: "9".repeat(40),
        CODE_INCREMENTAL_CONFIG: JSON.stringify({ enabled: false }),
        SEC_INCREMENTAL_CONFIG: JSON.stringify({ enabled: false }),
        CODE_STAGE_CONFIG: JSON.stringify({
          model: "claude-opus-5-5",
          effort: "high",
          maxTurns: 25,
          prompt: "",
        }),
        SEC_STAGE_CONFIG: JSON.stringify({
          model: "claude-opus-5-5",
          effort: "high",
          maxTurns: 25,
          prompt: "",
        }),
        PARTITION_MATRIX: JSON.stringify({ partition: [] }),
        ...extraEnv,
      },
    });
    return outputs["policy-digest"];
  };

  const baseline = await runDigest();
  const changedModel = await runDigest({
    CODE_STAGE_CONFIG: JSON.stringify({
      model: "claude-sonnet-5-5",
      effort: "high",
      maxTurns: 25,
      prompt: "",
    }),
  });
  const changedOverride = await runDigest({ OVERRIDE_EFFORT: "xhigh" });

  assert.notEqual(baseline, changedModel);
  assert.notEqual(baseline, changedOverride);
  for (const stage of ["code-review", "security-review"]) {
    const file = path.join(contextDir, `review-prompt-${stage}.md`);
    fs.writeFileSync(file, "Review prompt v2 with stricter rule\n");
    assert.notEqual(await runDigest(), baseline, `the ${stage} prompt must change policy_digest`);
    fs.rmSync(file);
    await assert.rejects(runDigest(), /ENOENT/u, `a missing ${stage} prompt must stop the job`);
    writeStagedPrompts(contextDir);
  }

  for (const file of ["owner-threat-model.md", "policy-context.md", "org-review.md"]) {
    const unstaged = await runDigest();
    fs.writeFileSync(path.join(contextDir, file), "Rules v1\n", "utf8");
    const first = await runDigest();
    assert.notEqual(first, unstaged, `staging ${file} must change policy_digest`);
    assert.equal(await runDigest(), first, `an unchanged ${file} must keep policy_digest`);
    fs.writeFileSync(path.join(contextDir, file), "Rules v2\n", "utf8");
    assert.notEqual(await runDigest(), first, `a changed ${file} must change policy_digest`);
  }

  const resolveWf = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/_resolve-pr-context.yml"),
    "utf8",
  );
  assert.match(resolveWf, /code-stage-config/u);
  assert.match(resolveWf, /sec-stage-config/u);
  const incAction = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/resolve-incremental-review/action.yml"),
    "utf8",
  );
  assert.match(incAction, /CODE_STAGE_CONFIG:/u);
  assert.match(incAction, /SEC_STAGE_CONFIG:/u);
  assert.match(incAction, /OVERRIDE_MODEL:/u);
});

test("resolveIncrementalReviewState warns loudly and fails closed on HTTP 403 missing actions:read or checks:read", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const tmp = makeTemporaryDirectory("inc-403-warning-");
  const contextDir = path.join(tmp, "context");
  fs.mkdirSync(contextDir, { recursive: true });
  writeStagedPrompts(contextDir);
  fs.writeFileSync(
    path.join(contextDir, "partition-summary.json"),
    JSON.stringify({ tier: 1, partitions: [] }),
  );
  const warnings = [];
  const outputs = {};
  const err403 = Object.assign(new Error("Resource not accessible by integration"), {
    status: 403,
  });

  await resolveIncrementalReviewState({
    github: {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => {
            throw err403;
          },
        },
      },
    },
    context: {
      repo: { owner: "acme", repo: "demo" },
      eventName: "pull_request",
    },
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      info: () => {},
      warning: (msg) => {
        warnings.push(String(msg));
      },
    },
    env: {
      GITHUB_WORKSPACE: tmp,
      CONTEXT_DIR: contextDir,
      PR_NUMBER: "42",
      HEAD_SHA: "b".repeat(40),
      BASE_SHA: "a".repeat(40),
      MERGE_BASE: "a".repeat(40),
      BASE_REF: "main",
      CI_WORKFLOWS_SHA: "9".repeat(40),
      CODE_INCREMENTAL_CONFIG: JSON.stringify({ enabled: true }),
      SEC_INCREMENTAL_CONFIG: JSON.stringify({ enabled: true }),
      PARTITION_MATRIX: JSON.stringify({ partition: [] }),
    },
  });

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /actions: read/u);
  assert.match(warnings[0], /checks: read/u);
  assert.equal(outputs["code-carried-forward"], "false");
  assert.equal(outputs["security-carried-forward"], "false");
});

test("resolveIncrementalReviewState finds the prior review among newer unrelated runs, and after a policy change keeps only its round", async () => {
  const { resolveIncrementalReviewState } = await loadEsm(
    ".github/scripts/automation-pr-review-state.mjs",
  );
  const { CANONICAL_REVIEW_WORKFLOW_REF, REVIEW_CALLER_PATH } = await loadEsm(
    "packages/automation-core/src/index.ts",
  );
  const tmp = makeTemporaryDirectory("inc-review-lookup-");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir);
  const commit = (text) => commitFiles(repoDir, { "docs/guide.md": text });
  git(repoDir, "init", "--quiet", "--initial-branch=main");
  const baseSha = commitFiles(repoDir, {
    [REVIEW_CALLER_PATH]:
      "jobs:\n  review:\n    uses: melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main\n",
    "docs/guide.md": "base\n",
  });
  const priorHead = commit("round 1\n");
  const headSha = commit("round 2\n");
  const contentHash = "a".repeat(64);
  const partition = {
    id: "01",
    partitionId: "partition-01",
    contentHash,
    requiredFilesReviewed: ["docs/guide.md"],
  };
  const repository = { full_name: "melodic-software/demo" };
  const reviewRun = (id, prNumber) => ({
    id,
    run_attempt: 1,
    path: REVIEW_CALLER_PATH,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_sha: priorHead,
    repository,
    head_repository: repository,
    pull_requests: [{ number: prNumber }],
    referenced_workflows: [{ path: CANONICAL_REVIEW_WORKFLOW_REF }],
  });
  const newerRuns = Array.from({ length: 28 }, (_, i) => ({
    ...reviewRun(6000 + i, 77),
    referenced_workflows: [],
  }));

  async function resolve({ state, ciWorkflowsSha }) {
    const contextDir = fs.mkdtempSync(path.join(tmp, "ctx-"));
    writeStagedPrompts(contextDir);
    fs.writeFileSync(
      path.join(contextDir, "partition-summary.json"),
      JSON.stringify({ tier: 1, partitions: [partition] }),
    );
    const outputs = {};
    const queries = [];
    await resolveIncrementalReviewState({
      github: {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (query) => {
              queries.push(query);
              return {
                data: {
                  workflow_runs: state
                    ? [...newerRuns, reviewRun(5999, 78), reviewRun(5001, 77)]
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
        eventName: "pull_request",
        repo: { owner: "melodic-software", repo: "demo" },
      },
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
        CI_WORKFLOWS_SHA: ciWorkflowsSha,
      },
    });
    const findings = path.join(contextDir, "prior-findings.json");
    return {
      outputs,
      query: queries[0],
      mode: fs.existsSync(findings)
        ? JSON.parse(fs.readFileSync(findings, "utf8")).follow_up_mode
        : null,
    };
  }

  const policyA = "e".repeat(40);
  const first = await resolve({ state: null, ciWorkflowsSha: policyA });
  assert.equal(first.outputs["review-round"], "1");
  assert.equal(first.query.branch, "feat/demo");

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
  const { REVIEW_STATE_SCHEMA_VERSION } = await loadEsm(
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review-types.ts",
  );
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
    policy_digest: first.outputs["policy-digest"],
    unseen_files: [],
    round: 3,
    merge_risk_tier: "low",
    code_review: snapshot,
    security_review: snapshot,
  };

  const samePolicy = await resolve({ state, ciWorkflowsSha: policyA });
  assert.equal(samePolicy.outputs["review-round"], "4");
  assert.equal(samePolicy.outputs["code-carried-forward"], "true");
  assert.equal(samePolicy.outputs["security-carried-forward"], "true");

  const newPolicy = await resolve({ state, ciWorkflowsSha: "f".repeat(40) });
  assert.equal(newPolicy.outputs["review-round"], "4");
  assert.equal(newPolicy.mode, "blocking-only");
  assert.equal(newPolicy.outputs["code-carried-forward"], "false");
  assert.equal(newPolicy.outputs["security-carried-forward"], "false");
  assert.equal(newPolicy.outputs["origin-security-reviewed-sha"], "");

  const rebased = await resolve({
    state: { ...state, merge_base: "9".repeat(40) },
    ciWorkflowsSha: policyA,
  });
  assert.equal(rebased.outputs["review-round"], "1");
});

test("hasReviewWorkflowOfBase checks local trust paths when review caller references local .github paths", async () => {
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
    check(localBlock, { "packages/automation-core/src/index.ts": "export const v = 2;\n" }),
    false,
  );
  assert.equal(check(localBlock, { "package.json": '{"name":"demo","imports":{}}\n' }), false);
  assert.equal(check(localBlock, { "package-lock.json": '{"lockfileVersion":4}\n' }), false);
  assert.equal(check(localBlock, { "docs/guide.md": "ok\n" }), true);
  assert.equal(check(external, { ".github/workflows/helper.yml": "name: pr\n" }), true);
  assert.equal(
    check(external, { "packages/automation-core/src/index.ts": "export const v = 2;\n" }),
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
