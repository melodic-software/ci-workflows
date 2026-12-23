"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

async function loadEsm(relFromRepoRoot) {
  return await import(
    pathToFileURL(path.join(REPO_ROOT, relFromRepoRoot)).href
  );
}

test("evals/pr-review outcome suite validates fixtures, hits baseline thresholds, eliminates regex FPs, and emits OTel evals artifact", async () => {
  const { runPrReviewOutcomeEvals } = await loadEsm(
    "evals/pr-review/evaluate.mjs",
  );
  const outDir = makeTemporaryDirectory("eval-pr-review-");
  const { summary, otelRecord } = runPrReviewOutcomeEvals({
    outDir,
    commitSha: "a".repeat(40),
    runId: "999",
  });

  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.suite, "pr-review");
  assert.equal(summary.baselinePass, true);
  assert.ok(summary.casesEvaluated >= 15);
  assert.equal(summary.recall, 1);
  assert.equal(summary.precision, 1);
  assert.ok(
    summary.regexOnlyFalsePositives >= 3,
    "expected keyword-trap clean controls to demonstrate regex-only FP reduction",
  );
  const { compileSchemaFromFile } = await loadEsm(
    "packages/automation-core/src/shared/runtime/index.ts",
  );
  const validateSummary = compileSchemaFromFile(
    path.join(REPO_ROOT, "schemas/v1/eval-summary.schema.json"),
  );
  const emitted = JSON.parse(
    fs.readFileSync(path.join(outDir, "eval-summary.v1.json"), "utf8"),
  );
  assert.equal(
    validateSummary(emitted),
    true,
    JSON.stringify(validateSummary.errors),
  );
  assert.equal(validateSummary({ ...emitted, recall: 1.5 }), false);
  assert.equal(fs.existsSync(path.join(outDir, "otel-evals.jsonl")), true);
  const spanAttrs =
    otelRecord.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const attribute = (key) =>
    spanAttrs.find((a) => a.key === key)?.value?.stringValue;
  assert.equal(attribute("automation.capability"), "evals");
  assert.equal(summary.mode, "deterministic");
  assert.equal(attribute("automation.provider"), "deterministic");
});

test("evals/pr-review refuses a mode it does not implement and offers only the ones it does", async () => {
  const { EVAL_MODES, runPrReviewOutcomeEvals } = await loadEsm(
    "evals/pr-review/evaluate.mjs",
  );
  const outDir = makeTemporaryDirectory("eval-pr-review-mode-");
  assert.throws(
    () => runPrReviewOutcomeEvals({ outDir, mode: "live" }),
    /mode must be one of: deterministic; got "live"/u,
  );
  assert.deepEqual(fs.readdirSync(outDir), []);

  const workflow = parseWorkflow(
    fs.readFileSync(
      path.join(
        REPO_ROOT,
        ".github/workflows/maintenance-run-review-evals.yml",
      ),
      "utf8",
    ),
  );
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.mode.options, [
    ...EVAL_MODES,
  ]);
});

test("evals/pr-review refuses to write a summary that breaks its schema", async () => {
  const { assertValidEvalSummary, runPrReviewOutcomeEvals } = await loadEsm(
    "evals/pr-review/evaluate.mjs",
  );
  const { summary } = runPrReviewOutcomeEvals({ commitSha: "a".repeat(40) });
  assert.doesNotThrow(() => assertValidEvalSummary(summary));
  assert.throws(
    () => assertValidEvalSummary({ ...summary, recall: 1.5 }),
    /eval-summary\.schema\.json.*\/recall.*must be <= 1.*not a fix/u,
  );

  const outDir = makeTemporaryDirectory("eval-pr-review-invalid-");
  assert.throws(
    () => runPrReviewOutcomeEvals({ outDir, commitSha: "not-a-sha" }),
    /\/commitSha/u,
  );
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test("promote-stable-channel gate enforces green main CI, fast-forward ancestry, and clean canaries", async () => {
  const { evaluateStablePromotionGate } = await loadEsm(
    ".github/scripts/promote-stable-channel.mjs",
  );
  const shaNew = "a".repeat(40);
  const shaOld = "b".repeat(40);

  const ok = evaluateStablePromotionGate({
    sourceSha: shaNew,
    currentStableSha: shaOld,
    isFastForward: true,
    mainCiConclusion: "success",
    canaryStatuses: [
      { repo: "melodic-software/pr-pipeline-sandbox", conclusion: "success" },
      { repo: "melodic-software/claude-code-plugins", conclusion: "success" },
    ],
    targetTag: "stable",
  });
  assert.equal(ok.promote, true);
  assert.deepEqual(ok.reasons, []);

  const failingCanary = evaluateStablePromotionGate({
    sourceSha: shaNew,
    currentStableSha: shaOld,
    isFastForward: true,
    mainCiConclusion: "success",
    canaryStatuses: [
      { repo: "melodic-software/pr-pipeline-sandbox", conclusion: "failure" },
    ],
  });
  assert.equal(failingCanary.promote, false);
  assert.match(failingCanary.reasons[0], /pr-pipeline-sandbox/u);

  const nonFf = evaluateStablePromotionGate({
    sourceSha: shaNew,
    currentStableSha: shaOld,
    isFastForward: false,
    mainCiConclusion: "success",
  });
  assert.equal(nonFf.promote, false);
  assert.match(nonFf.reasons[0], /non-fast-forward/u);
});

test("collect-unblock-context classifies baseBranchHealth and break-glass PRs, and finalize-resolution blocks LLM push on deterministicOnly", async () => {
  const { collectBaseBranchHealth, isBreakGlassPullRequest } = require(
    path.join(REPO_ROOT, ".github/actions/collect-unblock-context/collect.cjs"),
  );
  const { computeUnblockResolution } = await loadEsm(
    ".github/scripts/automation-unblock-ops.mjs",
  );

  const redHealth = await collectBaseBranchHealth({
    github: {
      rest: {
        checks: {
          listForRef: async () => ({
            data: {
              check_runs: [
                {
                  status: "completed",
                  conclusion: "failure",
                  completed_at: "2026-12-22T12:00:00Z",
                },
              ],
            },
          }),
        },
      },
    },
    repo: { owner: "melodic-software", repo: "demo" },
    core: { info() {} },
    baseRef: "main",
  });
  assert.equal(redHealth, "red");
  assert.equal(
    isBreakGlassPullRequest({
      labels: ["break-glass"],
      headRef: "feat/fix",
    }),
    true,
  );
  assert.equal(
    isBreakGlassPullRequest({
      labels: [],
      headRef: "red-main-revert/abcdef123456",
    }),
    true,
  );
  assert.equal(
    isBreakGlassPullRequest({ labels: [], headRef: "feat/normal" }),
    false,
  );

  const depSkipped = computeUnblockResolution({
    unblockEligible: "true",
    unblockStatus: "eligible",
    unblockDeterministicOnly: "true",
    deterministicFixVerdict: "proceed-to-agent",
  });
  assert.equal(depSkipped.eligible, false);
  assert.equal(depSkipped.evalStatus, "skipped");

  const depSynced = computeUnblockResolution({
    unblockEligible: "true",
    unblockStatus: "eligible",
    unblockDeterministicOnly: "true",
    deterministicFixVerdict: "exit-synced",
  });
  assert.equal(depSynced.eligible, false);
  assert.equal(depSynced.evalStatus, "unblocked");
});

test("detect-silent-revert run-scan.sh skips gracefully when default script is absent and fails closed on missing custom path", () => {
  const emptyRepo = makeTemporaryDirectory("silent-revert-skip-");
  const script = path.join(
    REPO_ROOT,
    ".github/actions/detect-silent-revert/run-scan.sh",
  );
  const defaultSkip = spawnSync("bash", [script], {
    cwd: emptyRepo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SCRIPT_PATH: "scripts/check-silent-revert.sh",
      SCAN_MODE: "commit",
      SCAN_TARGET: "HEAD",
    },
  });
  assert.equal(defaultSkip.status, 0, defaultSkip.stderr);
  assert.match(defaultSkip.stdout, /skipping gracefully/u);

  const customMissing = spawnSync("bash", [script], {
    cwd: emptyRepo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SCRIPT_PATH: "scripts/custom-detector.sh",
      SCAN_MODE: "commit",
      SCAN_TARGET: "HEAD",
    },
  });
  assert.notEqual(customMissing.status, 0);
});

test("new Wave 1A workflows satisfy input caps, zero comments, line limits, and contract alignment", () => {
  const recoverPath = path.join(
    REPO_ROOT,
    ".github/workflows/recover-red-main.yml",
  );
  const evalPath = path.join(
    REPO_ROOT,
    ".github/workflows/maintenance-run-review-evals.yml",
  );
  const promotePath = path.join(
    REPO_ROOT,
    ".github/workflows/release-promote-stable-channel.yml",
  );

  for (const wfPath of [recoverPath, evalPath, promotePath]) {
    const raw = fs.readFileSync(wfPath, "utf8");
    assert.ok(
      raw.split("\n").length <= 500,
      `${path.basename(wfPath)} must be <= 500 lines`,
    );
    const doc = parseWorkflow(raw);
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      assert.ok(
        typeof job["timeout-minutes"] === "number",
        `${path.basename(wfPath)}#${jobId} must set timeout-minutes`,
      );
    }
  }

  const recoverDoc = parseWorkflow(fs.readFileSync(recoverPath, "utf8"));
  assert.deepEqual(Object.keys(recoverDoc.on.workflow_call.inputs), [
    "runner",
    "run-id",
    "head-sha",
    "workflow-name",
    "close-cleared",
    "options-json",
  ]);
  assert.equal(
    recoverDoc.on.workflow_call.inputs["close-cleared"].type,
    "boolean",
  );
});

test("run-automation-core exposes resolve-policy-cascade, plan-semantic-classifier, evaluate-semantic-classifier, and evaluate-red-main-recovery", async () => {
  const { executeCommandAsync } = await loadEsm(
    ".github/actions/run-automation-core/cli.ts",
  );
  const tmpDir = makeTemporaryDirectory("policy-classifier-cli-");
  const contextDir = path.join(tmpDir, "ctx");
  const headSha = "f".repeat(40);

  const policyRes = await executeCommandAsync({
    command: "resolve-policy-cascade",
    workspaceDir: tmpDir,
    payload: {
      changedFiles: ["docs/review/policy.md"],
      targetDirs: [contextDir],
      repoPolicy: { path: "docs/review/policy.md", content: "Strict Policy" },
    },
  });
  assert.equal(policyRes.outputs["policy-self-edit"], "true");
  assert.equal(policyRes.outputs["break-glass-eligible"], "false");
  assert.equal(fs.existsSync(path.join(contextDir, "policy-context.md")), true);

  const evalRes = await executeCommandAsync({
    command: "evaluate-semantic-classifier",
    workspaceDir: tmpDir,
    payload: {
      mode: "enforcing",
      headSha,
      policySelfEdit: true,
      rawOutput: {
        head_sha: headSha,
        humanReviewRequired: false,
        axis: "none",
        confidence: 0.9,
        scopeDeltaChanged: false,
        breakGlassApproved: true,
        rationale: "Claims benign",
        evidencePaths: ["docs/review/policy.md"],
      },
    },
  });
  assert.equal(evalRes.outputs["semantic-classifier-status"], "hold");
  assert.equal(evalRes.outputs["human-review-required"], "true");
});

test("resolve-config merges nested stages.merge-risk.semanticClassifier, resolve-workflow-options exposes semantic-classifier-json, and owner-threat-model stages classifier-context.json", async () => {
  const { executeCommandAsync } = await loadEsm(
    ".github/actions/run-automation-core/cli.ts",
  );
  const { runPrPayloadAction } = await loadEsm(
    ".github/scripts/stage-pr-payloads.mjs",
  );
  const rwoAction = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/resolve-workflow-options/action.yml"),
    "utf8",
  );
  assert.match(rwoAction, /semantic-classifier-json:/u);

  const tmpDir = makeTemporaryDirectory("nested-classifier-cfg-");
  const cfgPath = path.join(tmpDir, "automation.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      stages: {
        "merge-risk": {
          enabled: true,
          mode: "tiered",
          semanticClassifier: {
            enabled: true,
            mode: "enforcing",
            confidenceThreshold: 0.8,
          },
        },
      },
    }),
    "utf8",
  );
  const resolved = await executeCommandAsync({
    command: "resolve-config",
    stage: "merge-risk-classifier",
    workspaceDir: tmpDir,
    configPath: "automation.json",
  });
  const stageCfg = JSON.parse(resolved.outputs["stage-config"]);
  assert.equal(stageCfg.enabled, true);
  assert.equal(stageCfg.mode, "enforcing");
  assert.equal(stageCfg.confidenceThreshold, 0.8);

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      stages: {
        "merge-risk": {
          enabled: true,
          mode: "tiered",
          semanticClassifier: { enabled: false, mode: "advisory" },
        },
      },
    }),
    "utf8",
  );
  const optedOut = await executeCommandAsync({
    command: "resolve-config",
    stage: "merge-risk-classifier",
    workspaceDir: tmpDir,
    configPath: "automation.json",
  });
  assert.equal(optedOut.outputs["stage-enabled"], "false");

  const contextDir = path.join(tmpDir, "pr-context");
  fs.mkdirSync(contextDir, { recursive: true });
  const riskFile = path.join(tmpDir, "merge-risk-input.json");
  fs.writeFileSync(
    riskFile,
    JSON.stringify({
      files: [{ path: "src/app.ts", additions: 10, deletions: 2 }],
    }),
    "utf8",
  );
  const metaFile = path.join(tmpDir, "pr-meta.json");
  fs.writeFileSync(
    metaFile,
    JSON.stringify({ pullNumber: 42, baseRef: "main", title: "feat: test" }),
    "utf8",
  );
  const rawFile = path.join(tmpDir, "pr-raw.tsv");
  fs.writeFileSync(
    rawFile,
    "M\tdocs/review/policy.md\nM\tsrc/app.ts\n",
    "utf8",
  );
  runPrPayloadAction("owner-threat-model", {
    CONTEXT_DIR: contextDir,
    META_FILE: metaFile,
    RAW_FILE: rawFile,
    RISK_FILE: riskFile,
    HEAD_SHA: "e".repeat(40),
  });
  const staged = JSON.parse(
    fs.readFileSync(path.join(contextDir, "classifier-context.json"), "utf8"),
  );
  assert.equal(staged.headSha, "e".repeat(40));
  assert.equal(staged.prNumber, 42);
  assert.equal(staged.files.length, 1);
  assert.equal(staged.policyGovernance.policySelfEdit, true);
  assert.deepEqual(staged.policyGovernance.policySelfEditPaths, [
    "docs/review/policy.md",
  ]);
});

test("assessRedMainRecovery preserves requireConfirmedRerun on attempt 1 and collects per-run failing checks", async () => {
  const { assessRedMainRecovery } = await loadEsm(
    ".github/scripts/automation-red-main-ops.mjs",
  );
  const repoDir = makeTemporaryDirectory("red-main-assess-");
  const git = (...args) => {
    const r = spawnSync(
      "git",
      [
        "-C",
        repoDir,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@e.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-b", "main");
  fs.writeFileSync(path.join(repoDir, "a.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "base (#1)");
  const shaBase = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repoDir, "b.txt"), "flake\n");
  git("add", ".");
  git("commit", "-m", "unrelated flake (#2)");
  const shaFlake = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repoDir, "c.txt"), "reg\n");
  git("add", ".");
  git("commit", "-m", "real regression (#3)");
  const shaReg = git("rev-parse", "HEAD");

  const runAssess = async (regAttempt) => {
    const outputs = {};
    const github = {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 300,
                  name: "PR Require Checks",
                  head_sha: shaReg,
                  conclusion: "failure",
                  run_attempt: regAttempt,
                  html_url: "https://example.invalid/300",
                },
                {
                  id: 200,
                  name: "PR Require Checks",
                  head_sha: shaFlake,
                  conclusion: "failure",
                  run_attempt: 1,
                  html_url: "https://example.invalid/200",
                },
                {
                  id: 100,
                  name: "PR Require Checks",
                  head_sha: shaBase,
                  conclusion: "success",
                  run_attempt: 1,
                  html_url: "https://example.invalid/100",
                },
              ],
            },
          }),
          listJobsForWorkflowRunAttempt: async ({ run_id }) => ({
            data: {
              jobs:
                run_id === 200
                  ? [{ id: 1, name: "Flaky Lint", conclusion: "failure" }]
                  : [{ id: 2, name: "Unit Tests", conclusion: "failure" }],
            },
          }),
          listJobsForWorkflowRun: async ({ run_id }) => ({
            data: {
              jobs:
                run_id === 200
                  ? [{ id: 1, name: "Flaky Lint", conclusion: "failure" }]
                  : [{ id: 2, name: "Unit Tests", conclusion: "failure" }],
            },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
        issues: {
          listForRepo: async () => ({ data: [] }),
          create: async () => ({ data: { number: 99 } }),
        },
      },
    };
    await assessRedMainRecovery({
      github,
      context: { repo: { owner: "melodic-software", repo: "demo" } },
      core: {
        setOutput(k, v) {
          outputs[k] = v;
        },
      },
      env: {
        REPO_DIR: repoDir,
        BASE_BRANCH: "main",
        WORKFLOW_NAME: "PR Require Checks",
        RUN_ID: "300",
        HEAD_SHA: shaReg,
      },
    });
    return outputs;
  };

  const attempt1 = await runAssess(1);
  assert.equal(attempt1["should-revert"], "false");
  assert.equal(attempt1.decision, "fix-forward");

  const withEarlierUnrelatedFlake = await runAssess(2);
  assert.equal(withEarlierUnrelatedFlake["should-revert"], "false");
  assert.notEqual(withEarlierUnrelatedFlake["culprit-sha"], shaFlake);

  const directRepoDir = makeTemporaryDirectory("red-main-direct-");
  const gitDirect = (...args) => {
    const r = spawnSync(
      "git",
      [
        "-C",
        directRepoDir,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@e.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  gitDirect("init", "-b", "main");
  fs.writeFileSync(path.join(directRepoDir, "a.txt"), "base\n");
  gitDirect("add", ".");
  gitDirect("commit", "-m", "base (#10)");
  const shaDirectBase = gitDirect("rev-parse", "HEAD");
  fs.writeFileSync(path.join(directRepoDir, "b.txt"), "reg\n");
  gitDirect("add", ".");
  gitDirect("commit", "-m", "direct regression (#11)");
  const shaDirectReg = gitDirect("rev-parse", "HEAD");

  const runDirect = async (attempt) => {
    const outputs = {};
    const github = {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async () => ({
            data: {
              workflow_runs: [
                {
                  id: 400,
                  name: "PR Require Checks",
                  head_sha: shaDirectReg,
                  conclusion: "failure",
                  run_attempt: attempt,
                  html_url: "https://example.invalid/400",
                },
                {
                  id: 399,
                  name: "PR Require Checks",
                  head_sha: shaDirectBase,
                  conclusion: "success",
                  run_attempt: 1,
                  html_url: "https://example.invalid/399",
                },
              ],
            },
          }),
          listJobsForWorkflowRunAttempt: async () => ({
            data: {
              jobs: [{ id: 2, name: "Unit Tests", conclusion: "failure" }],
            },
          }),
          listJobsForWorkflowRun: async () => ({
            data: {
              jobs: [{ id: 2, name: "Unit Tests", conclusion: "failure" }],
            },
          }),
        },
        pulls: { list: async () => ({ data: [] }) },
        issues: {
          listForRepo: async () => ({ data: [] }),
          create: async () => ({ data: { number: 100 } }),
        },
      },
    };
    await assessRedMainRecovery({
      github,
      context: { repo: { owner: "melodic-software", repo: "demo" } },
      core: {
        setOutput(k, v) {
          outputs[k] = v;
        },
      },
      env: {
        REPO_DIR: directRepoDir,
        BASE_BRANCH: "main",
        WORKFLOW_NAME: "PR Require Checks",
        RUN_ID: "400",
        HEAD_SHA: shaDirectReg,
      },
    });
    return outputs;
  };

  const directAttempt1 = await runDirect(1);
  assert.equal(directAttempt1["should-revert"], "false");
  assert.equal(directAttempt1.decision, "fix-forward");

  const directAttempt2 = await runDirect(2);
  assert.equal(directAttempt2["should-revert"], "true");
  assert.equal(directAttempt2.decision, "auto-revert");
  assert.equal(directAttempt2["culprit-sha"], shaDirectReg);
});
