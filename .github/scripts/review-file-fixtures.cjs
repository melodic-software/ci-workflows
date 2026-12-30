"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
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
        partition_id: "p01",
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

function stageReviewContext(contextDir, { filesTruncated = false, commitsTruncated = false } = {}) {
  for (const stage of ["code-review", "security-review"]) {
    fs.writeFileSync(path.join(contextDir, `review-prompt-${stage}.md`), "Review prompt v1\n");
  }
  fs.writeFileSync(
    path.join(contextDir, "policy-input.json"),
    JSON.stringify({ filesTruncated, commitsTruncated }),
  );
}

async function listAttemptJobs({ run_id, attempt_number }) {
  return {
    data: { jobs: [{ id: 1, run_id, run_attempt: attempt_number, conclusion: "success" }] },
  };
}

function mockReviewGit(t, { headSha, baseSha, holdTip, workflow, ownCaller }) {
  const responses = {
    show: { status: 0, stdout: `jobs:\n  review:\n    uses: ${workflow}\n` },
    "ls-tree": { status: 0, stdout: "unchanged" },
    "rev-parse": { status: 0, stdout: baseSha },
    "rev-list": { status: 0, stdout: headSha },
    "show-ref": { status: 1 },
    "ls-remote": { status: 2 },
    "cat-file": { status: 0 },
    fetch: { status: 0 },
  };
  const mock = t.mock.method(childProcess, "spawnSync", (cmd, args, { encoding } = {}) => {
    if (cmd !== "git") throw new Error(cmd);
    if (args[0] === "merge-base")
      return { status: Number(args[2] === holdTip && args[3] === baseSha) };
    if (ownCaller && args[0] === "ls-tree" && args[1] === headSha)
      return { status: 0, stdout: ownCaller };
    if (args.includes("diff")) return { status: 0, stdout: encoding ? "" : Buffer.alloc(0) };
    if (responses[args[0]]) return responses[args[0]];
    throw new Error(args.join(" "));
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

module.exports = { listAttemptJobs, mockReviewGit, reviewFileOf, stageReviewContext };
