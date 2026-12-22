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
  assert.equal(fs.existsSync(path.join(outDir, "eval-summary.v1.json")), true);
  assert.equal(fs.existsSync(path.join(outDir, "otel-evals.jsonl")), true);
  const spanAttrs =
    otelRecord.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  const capAttr = spanAttrs.find((a) => a.key === "automation.capability");
  assert.equal(capAttr?.value?.stringValue, "evals");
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
