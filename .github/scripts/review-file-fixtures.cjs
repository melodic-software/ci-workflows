"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const ROOT = path.resolve(__dirname, "../..");
const load = (file) => import(pathToFileURL(path.join(ROOT, file)).href);
const HEAD = "a".repeat(40);
const SHA = "b".repeat(40);

/** Text of the review file that the real reducer writes for one partition that passed. */
async function reviewFileOf(
  settings,
  { baseRef = "main", prNumber = 7, runId = 5001, unseenFiles = [] } = {},
) {
  const { computeBaseReviewFlags } = await load(".github/scripts/stage-security-coverage.mjs");
  const { executeCommandAsync } = await load(".github/actions/run-automation-core/cli.ts");
  const flags = computeBaseReviewFlags(
    { STAGE: "all", CODE_EN: "true", SEC_EN: "true", ...settings },
    false,
  );
  const directory = makeTemporaryDirectory("review-file-");
  const outputs = path.join(directory, "outputs");
  fs.mkdirSync(outputs);
  for (const stage of ["code-review", "security-review"]) {
    fs.writeFileSync(
      path.join(outputs, `automation-structured-output-${stage}-p01-primary-1.json`),
      JSON.stringify({
        head_sha: HEAD,
        coverage_mode: "full",
        files_reviewed: ["a.md"],
        verdict: "pass",
        findings: [],
        summary: "clean",
      }),
    );
  }
  const file = path.join(directory, "review-state.json");
  await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payload: {
      repository: "acme/app",
      prNumber,
      headSha: HEAD,
      ...(baseRef ? { baseRef } : {}),
      baseSha: SHA,
      mergeBase: SHA,
      policyDigest: "c".repeat(64),
      runId,
      runAttempt: "1",
      ctxResult: "success",
      stage: settings.STAGE ?? "all",
      runCodeReview: flags.runCode,
      runSecurityReview: flags.runSec,
      securitySkipReason: flags.secSkipReason,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      partitionSummary: {
        schema_version: 1,
        coverage_mode: "full",
        unseen_files: unseenFiles,
        partitions: [{ id: "01", partitionId: "p01", requiredFilesReviewed: ["a.md"] }],
      },
      reviewStateOutFile: file,
      structuredOutputsDir: outputs,
    },
  });
  return fs.readFileSync(file, "utf8");
}

/** Stage what `collect-pr-review-context` leaves for the incremental review step. */
function stageReviewContext(contextDir, { filesTruncated = false, commitsTruncated = false } = {}) {
  for (const stage of ["code-review", "security-review"]) {
    fs.writeFileSync(path.join(contextDir, `review-prompt-${stage}.md`), "Review prompt v1\n");
  }
  fs.writeFileSync(
    path.join(contextDir, "policy-input.json"),
    JSON.stringify({ filesTruncated, commitsTruncated }),
  );
}

/** GitHub's jobs of one run attempt: the one job that `details_url` in these tests names. */
async function listAttemptJobs({ run_id, attempt_number }) {
  return {
    data: { jobs: [{ id: 1, run_id, run_attempt: attempt_number, conclusion: "success" }] },
  };
}

module.exports = { listAttemptJobs, reviewFileOf, stageReviewContext };
