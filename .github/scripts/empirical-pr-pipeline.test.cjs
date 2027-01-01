"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

require("./use-text-rules-fixture.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

async function loadEsm(relFromRepoRoot) {
  return await import(pathToFileURL(path.join(REPO_ROOT, relFromRepoRoot)).href);
}

test("evals/pr-review outcome suite validates fixtures, hits baseline thresholds, eliminates regex FPs, and emits OTel evals artifact", async () => {
  const { runPrReviewOutcomeEvals } = await loadEsm("evals/pr-review/evaluate.mjs");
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
  assert.equal(
    summary.regexOnlyFalsePositives,
    1,
    "expected routine doc/test keyword traps to avoid regex escalation while preserving genuine code-path trap for semantic disambiguation",
  );
  const { compileSchemaFromFile } = await loadEsm(
    "packages/automation-core/src/shared/runtime/index.ts",
  );
  const validateSummary = compileSchemaFromFile(
    path.join(REPO_ROOT, "schemas/v1/eval-summary.schema.json"),
  );
  const emitted = JSON.parse(fs.readFileSync(path.join(outDir, "eval-summary.v1.json"), "utf8"));
  assert.equal(validateSummary(emitted), true, JSON.stringify(validateSummary.errors));
  assert.equal(validateSummary({ ...emitted, recall: 1.5 }), false);
  assert.equal(fs.existsSync(path.join(outDir, "otel-evals.jsonl")), true);
  const spanAttrs = otelRecord.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const attribute = (key) => spanAttrs.find((a) => a.key === key)?.value?.stringValue;
  assert.equal(attribute("automation.capability"), "evals");
  assert.equal(summary.mode, "deterministic");
  assert.equal(attribute("automation.provider"), "deterministic");
});

test("evals/pr-review refuses a mode it does not implement and offers only the ones it does", async () => {
  const { EVAL_MODES, runPrReviewOutcomeEvals } = await loadEsm("evals/pr-review/evaluate.mjs");
  const outDir = makeTemporaryDirectory("eval-pr-review-mode-");
  assert.throws(
    () => runPrReviewOutcomeEvals({ outDir, mode: "unsupported" }),
    /mode must be one of: deterministic, live; got "unsupported"/u,
  );
  assert.deepEqual(fs.readdirSync(outDir), []);

  const workflow = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/maintenance-run-review-evals.yml"),
      "utf8",
    ),
  );
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.mode.options, [...EVAL_MODES]);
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
  assert.throws(() => runPrReviewOutcomeEvals({ outDir, commitSha: "not-a-sha" }), /\/commitSha/u);
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test("collect-unblock-context classifies baseBranchHealth and break-glass PRs, and finalize-resolution blocks LLM push on deterministicOnly", async () => {
  const { collectBaseBranchHealth, isBreakGlassPullRequest } = require(
    path.join(REPO_ROOT, ".github/actions/collect-unblock-context/collect.cjs"),
  );
  const { computeUnblockResolution } = await loadEsm(".github/scripts/automation-unblock-ops.mjs");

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
  assert.equal(isBreakGlassPullRequest({ labels: ["break-glass"], headRef: "feat/fix" }), true);
  assert.equal(
    isBreakGlassPullRequest({ labels: [], headRef: "red-main-revert/abcdef123456" }),
    true,
  );
  assert.equal(isBreakGlassPullRequest({ labels: [], headRef: "feat/normal" }), false);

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
  const script = path.join(REPO_ROOT, ".github/actions/detect-silent-revert/run-scan.sh");
  const runScan = (scriptPath) =>
    spawnSync("bash", [script], {
      cwd: emptyRepo,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        SCRIPT_PATH: scriptPath,
        SCAN_MODE: "commit",
        SCAN_TARGET: "HEAD",
      },
    });
  const defaultSkip = runScan("scripts/check-silent-revert.sh");
  assert.equal(defaultSkip.status, 0, defaultSkip.stderr);
  assert.match(defaultSkip.stdout, /skipping gracefully/u);

  const customMissing = runScan("scripts/custom-detector.sh");
  assert.notEqual(customMissing.status, 0);
});

test("new Wave 1A workflows satisfy line limits and set timeouts, and recover-red-main keeps its inputs", () => {
  const recoverPath = path.join(REPO_ROOT, ".github/workflows/recover-red-main.yml");
  const evalPath = path.join(REPO_ROOT, ".github/workflows/maintenance-run-review-evals.yml");

  for (const wfPath of [recoverPath, evalPath]) {
    const raw = fs.readFileSync(wfPath, "utf8");
    assert.ok(raw.split("\n").length <= 500, `${path.basename(wfPath)} must be <= 500 lines`);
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
    "run-id",
    "head-sha",
    "workflow-name",
    "close-cleared",
    "options-json",
    "verify-proceed",
  ]);
  assert.equal(recoverDoc.on.workflow_call.inputs["close-cleared"].type, "boolean");
});

test("run-automation-core exposes resolve-policy-cascade, plan-semantic-classifier, evaluate-semantic-classifier, and evaluate-red-main-recovery", async () => {
  const { executeCommandAsync } = await loadEsm(".github/actions/run-automation-core/cli.ts");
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

  const judge = async (verdict) => {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-semantic-classifier",
      workspaceDir: tmpDir,
      payload: {
        mode: "enforcing",
        headSha,
        policySelfEdit: true,
        rawOutput: {
          head_sha: headSha,
          confidence: 0.9,
          scopeDeltaChanged: false,
          breakGlassApproved: true,
          evidencePaths: ["docs/review/policy.md"],
          ...verdict,
        },
      },
    });
    return [outputs["semantic-classifier-status"], outputs["human-review-required"]];
  };
  assert.deepEqual(
    await judge({
      humanReviewRequired: true,
      axis: "security-critical",
      rationale: "Drops the rule that a token broker change waits for the owner",
    }),
    ["hold", "true"],
  );
  assert.deepEqual(
    await judge({ humanReviewRequired: false, axis: "none", rationale: "Only a link changes" }),
    ["pass", "false"],
  );
});

test("resolve-config merges nested stages.merge-risk.semanticClassifier, resolve-workflow-options exposes semantic-classifier-json, and owner-threat-model stages classifier-context.json", async () => {
  const { executeCommandAsync } = await loadEsm(".github/actions/run-automation-core/cli.ts");
  const { runPrPayloadAction } = await loadEsm(".github/scripts/stage-pr-payloads.mjs");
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
      reviewPolicy: { riskConfidence: 0.8 },
      stages: {
        "merge-risk": {
          enabled: true,
          mode: "tiered",
          semanticClassifier: { enabled: true, mode: "enforcing" },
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

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 1,
      stages: { "merge-risk-classifier": { mode: "enforcing" } },
    }),
    "utf8",
  );
  const directClassifierEnforcing = await executeCommandAsync({
    command: "resolve-config",
    stage: "merge-risk-classifier",
    workspaceDir: tmpDir,
    configPath: "automation.json",
  });
  assert.equal(directClassifierEnforcing.outputs["stage-mode"], "enforcing");

  const contextDir = path.join(tmpDir, "pr-context");
  fs.mkdirSync(contextDir, { recursive: true });
  const riskFile = path.join(tmpDir, "merge-risk-input.json");
  fs.writeFileSync(
    riskFile,
    JSON.stringify({ files: [{ path: "src/app.ts", additions: 10, deletions: 2 }] }),
    "utf8",
  );
  const metaFile = path.join(tmpDir, "pr-meta.json");
  fs.writeFileSync(
    metaFile,
    JSON.stringify({ pullNumber: 42, baseRef: "main", title: "feat: test" }),
    "utf8",
  );
  const rawFile = path.join(tmpDir, "pr-raw.tsv");
  fs.writeFileSync(rawFile, "M\tdocs/review/policy.md\nM\tsrc/app.ts\n", "utf8");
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
  assert.deepEqual(staged.policyGovernance.policySelfEditPaths, ["docs/review/policy.md"]);
});

function makeCommits(prefix, messages) {
  const repoDir = makeTemporaryDirectory(prefix);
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
  const shas = messages.map((message, index) => {
    fs.writeFileSync(path.join(repoDir, `${index}.txt`), `${message}\n`);
    git("add", ".");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  });
  return { repoDir, shas };
}

const workflowRun = (id, headSha, conclusion, runAttempt = 1) => ({
  id,
  name: "PR Require Checks",
  workflow_id: 77,
  event: "push",
  head_branch: "main",
  created_at: new Date(id).toISOString(),
  head_sha: headSha,
  conclusion,
  run_attempt: runAttempt,
  html_url: `https://example.invalid/${id}`,
});

async function assessRuns(repoDir, workflowRuns, failedJobName = () => "Unit Tests") {
  const { assessRedMainRecovery } = await loadEsm(".github/scripts/automation-red-main-ops.mjs");
  const outputs = {};
  const listJobs = async ({ run_id }) => ({
    data: { jobs: [{ id: run_id, name: failedJobName(run_id), conclusion: "failure" }] },
  });
  await assessRedMainRecovery({
    github: {
      paginate: async (list, params, mapPage = ({ data }) => data) =>
        mapPage(await list(params), () => {}),
      rest: {
        actions: {
          getWorkflowRunAttempt: async ({ run_id, attempt_number }) => ({
            data: { ...workflowRuns.find((run) => run.id === run_id), run_attempt: attempt_number },
          }),
          listWorkflowRuns: async ({ workflow_id, event, status, per_page }) => {
            const runs = workflowRuns.filter(
              (run) =>
                run.workflow_id === workflow_id &&
                run.event === event &&
                (!status || run.conclusion === status),
            );
            return { data: { workflow_runs: runs.slice(0, per_page), total_count: runs.length } };
          },
          listJobsForWorkflowRunAttempt: listJobs,
        },
        pulls: { list: async () => ({ data: [] }) },
        issues: {
          listForRepo: async () => ({ data: [] }),
          create: async () => ({ data: { number: 99 } }),
        },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "demo" } },
    core: {
      setOutput(k, v) {
        outputs[k] = v;
      },
    },
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      REPO_DIR: repoDir,
      BASE_BRANCH: "main",
      WORKFLOW_NAME: "PR Require Checks",
      RUN_ID: String(workflowRuns[0].id),
      RUN_ATTEMPT: String(workflowRuns[0].run_attempt),
      WORKFLOW_ID: String(workflowRuns[0].workflow_id),
      HEAD_SHA: workflowRuns[0].head_sha,
      BROKER_URL: "https://broker.example.invalid",
      BROKER_AUDIENCE: "lanes",
    },
  });
  return outputs;
}

test("assessRedMainRecovery preserves requireConfirmedRerun on attempt 1 and collects per-run failing checks", async () => {
  const flaky = makeCommits("red-main-assess-", [
    "base (#1)",
    "unrelated flake (#2)",
    "real regression (#3)",
  ]);
  const [shaBase, shaFlake, shaReg] = flaky.shas;
  const runAssess = (regAttempt) =>
    assessRuns(
      flaky.repoDir,
      [
        workflowRun(300, shaReg, "failure", regAttempt),
        workflowRun(200, shaFlake, "failure"),
        workflowRun(100, shaBase, "success"),
      ],
      (runId) => (runId === 200 ? "Flaky Lint" : "Unit Tests"),
    );

  const attempt1 = await runAssess(1);
  assert.equal(attempt1["should-revert"], "false");
  assert.equal(attempt1.decision, "fix-forward");

  const withEarlierUnrelatedFlake = await runAssess(2);
  assert.equal(withEarlierUnrelatedFlake["should-revert"], "false");
  assert.notEqual(withEarlierUnrelatedFlake["culprit-sha"], shaFlake);

  const direct = makeCommits("red-main-direct-", ["base (#10)", "direct regression (#11)"]);
  const [shaDirectBase, shaDirectReg] = direct.shas;
  const runDirect = (attempt) =>
    assessRuns(direct.repoDir, [
      workflowRun(400, shaDirectReg, "failure", attempt),
      workflowRun(399, shaDirectBase, "success"),
    ]);

  const directAttempt1 = await runDirect(1);
  assert.equal(directAttempt1["should-revert"], "false");
  assert.equal(directAttempt1.decision, "fix-forward");

  const directAttempt2 = await runDirect(2);
  assert.equal(directAttempt2["should-revert"], "true");
  assert.equal(directAttempt2.decision, "auto-revert");
  assert.equal(directAttempt2["culprit-sha"], shaDirectReg);
});
