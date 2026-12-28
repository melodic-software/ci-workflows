import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import {
  buildReviewNonPassStateArtifactName,
  RESOLVE_CONTEXT_CHECK_NAME,
  REVIEW_CALLER_PATH,
} from "#automation-core";

import { passFileRefusal, SHARED_REVIEW } from "../actions/_review-verdict/pass-file.mjs";
import { evaluateVerdictComment } from "../actions/_review-verdict/verdict-schema.mjs";
import { STANDARDS_LIST_PATH } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { executeCommandAsync } from "../actions/run-automation-core/cli.ts";
import { withReviewHoldRecord } from "./automation-pr-review-holds.mjs";
import { resolveIncrementalReviewState } from "./automation-pr-review-state.mjs";
import { collectOwnerReleaseEvidence } from "./collect-owner-release.mjs";
import { listAttemptJobs, stageReviewContext } from "./review-file-fixtures.cjs";
import { handlePrPlanStages } from "./stage-pr-policy.mjs";
import { handlePrReducePayload } from "./stage-pr-verdicts.mjs";
import { makeTemporaryDirectory } from "./temporary-directories.cjs";
import { zipOf } from "./zip-fixtures.cjs";

const repo = { owner: "acme", repo: "widgets" };
const repository = `${repo.owner}/${repo.repo}`;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const headRef = "feature";
const baseRef = "main";
const prNumber = 42;
const runId = 100;
const attempt = 1;
const bot = { id: 99, login: "melodic-automation-lanes[bot]", type: "Bot" };
const owner = { id: 101, login: "owner", type: "User" };
const command = `/release-hold ${headSha}`;
const heldAt = "2026-12-25T10:00:00Z";
const releasedAt = "2026-12-25T12:00:00Z";
const receipt = { user: owner, body: command, created_at: releasedAt, updated_at: releasedAt };
const files = ["app.ts"];
const message = "The application now sends data outside the organization.";
const success = "success";
const pass = "pass";
const escalate = "escalate";
const hold = "hold";
const coverage = "full";
const partition = {
  id: "01",
  partitionId: "p01",
  contentHash: "d".repeat(64),
  requiredFilesReviewed: files,
};
const summary = { coverage_mode: coverage, unseen_files: [], partitions: [partition] };
const all = "all";
const context = {
  repo,
  eventName: "pull_request",
  payload: { action: "unlabeled", label: { name: "needs-human" } },
};
const read = (file) => fs.readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const data = (result) => async () => ({ data: result });

function githubFor(comments, state) {
  const source = { full_name: repository };
  const run = {
    id: runId,
    run_attempt: attempt,
    status: "completed",
    conclusion: "failure",
    event: context.eventName,
    head_branch: headRef,
    head_sha: headSha,
    path: REVIEW_CALLER_PATH,
    head_repository: source,
    repository: source,
    referenced_workflows: [{ path: SHARED_REVIEW }],
  };
  const check = {
    app: { slug: "github-actions" },
    conclusion: success,
    name: RESOLVE_CONTEXT_CHECK_NAME,
    head_sha: headSha,
    details_url: `https://github.com/${repository}/actions/runs/${runId}/job/1`,
  };
  const pull = { headRefName: headRef, baseRefName: baseRef, baseChanges: { nodes: [] } };
  const name = buildReviewNonPassStateArtifactName(prNumber, runId, attempt);
  return {
    graphql: async () => ({ repository: { pullRequest: pull, pullRequests: { nodes: [pull] } } }),
    rest: {
      issues: { listComments: data(comments), listEvents: data([]) },
      pulls: { listReviews: data([]) },
      checks: { listForRef: data({ check_runs: [check] }) },
      actions: {
        listWorkflowRunsForRepo: data({ workflow_runs: state ? [run] : [] }),
        listJobsForWorkflowRunAttempt: listAttemptJobs,
        listWorkflowRunArtifacts: data({ artifacts: [{ name, id: 1 }] }),
        downloadArtifact: data(zipOf("review-state.json", JSON.stringify(state ?? {}))),
      },
    },
  };
}

function fixture(t) {
  const tmp = makeTemporaryDirectory("held-review-");
  const ctx = path.join(tmp, "pr-context");
  fs.mkdirSync(ctx);
  stageReviewContext(ctx);
  const policyInputFile = path.join(ctx, "policy-input.json");
  fs.writeFileSync(
    policyInputFile,
    JSON.stringify({ ...json(policyInputFile), files: files.map((filename) => ({ filename })) }),
  );
  const trusted = path.join(tmp, STANDARDS_LIST_PATH);
  fs.mkdirSync(path.dirname(trusted), { recursive: true });
  fs.writeFileSync(
    trusted,
    JSON.stringify({ version: 1, actors: [{ id: owner.id, login: owner.login, kind: "human" }] }),
  );
  const previous = process.env.STANDARDS_DIR;
  process.env.STANDARDS_DIR = tmp;
  t.after(() => {
    if (previous === undefined) delete process.env.STANDARDS_DIR;
    else process.env.STANDARDS_DIR = previous;
  });
  const env = {
    RUNNER_TEMP: tmp,
    CONTEXT_DIR: ctx,
    STANDARDS_DIR: tmp,
    PR_NUMBER: String(prNumber),
    HEAD_SHA: headSha,
    BASE_SHA: baseSha,
    MERGE_BASE: baseSha,
    BASE_REF: baseRef,
    GITHUB_HEAD_REF: headRef,
    STAGE: all,
    CODE_EN: "true",
    SEC_EN: "true",
    SPEC_EN: "true",
    CLASSIFIER_STAGE_CONFIG: JSON.stringify({ enabled: true }),
    OWNER_RELEASE_OUT: path.join(tmp, "evidence.json"),
  };
  const incrementalPlanFile = path.join(ctx, "incremental-plan.json");
  const reviewStateOutFile = path.join(tmp, "review-state.json");
  const commentOutFile = path.join(tmp, "comment.md");
  fs.writeFileSync(path.join(ctx, "partition-summary.json"), JSON.stringify(summary));
  fs.writeFileSync(path.join(tmp, "pr-raw.tsv"), "");
  const write = (lane, verdict, text = message) => {
    const findings =
      verdict === pass ? [] : [{ severity: "error", path: files[0], line: 2, message: text }];
    fs.writeFileSync(
      path.join(tmp, `automation-structured-output-${lane}-review-p01-primary-1.json`),
      JSON.stringify({
        head_sha: headSha,
        coverage_mode: coverage,
        files_reviewed: files,
        verdict,
        findings,
      }),
    );
  };
  const reduce = async (overrides = {}) => {
    const { outputs } = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payload: {
        repository,
        prNumber,
        runId,
        runAttempt: attempt,
        headSha,
        baseSha,
        baseRef,
        mergeBase: baseSha,
        ctxResult: success,
        stage: all,
        partitionSummary: summary,
        policyInputFile,
        runCodeReview: true,
        runSecurityReview: true,
        specSkip: true,
        structuredOutputsDir: tmp,
        incrementalPlanFile,
        reviewStateOutFile,
        commentOutFile,
        artifactOutFile: path.join(tmp, "report.md"),
        ...overrides,
      },
    });
    return { ...JSON.parse(outputs["result-json"]), body: read(commentOutFile) };
  };
  return { env, reduce, write, incrementalPlanFile, reviewStateOutFile };
}

test("a first escalation after a release restores the label and release command", async (t) => {
  const { reduce, write } = fixture(t);
  write("code", escalate);
  write("security", pass);
  const result = await reduce({
    ownerRelease: {
      reviews: [
        { authorId: owner.id, commitId: headSha, state: "APPROVED", submittedAt: releasedAt },
      ],
    },
  });
  assert.ok(result.ownerReleased);
  assert.equal(result.pipelineOutcome, hold);
  assert.ok(result.mergeRiskHold);
  assert.ok(result.body.includes(command));
});

for (const document of [
  "docs/review/ai-review-commit-status.md",
  "packages/automation-core/src/capabilities/merge-risk-policy/README.md",
]) {
  test(`${document} explains which escalation a release answers`, () => {
    const text = read(path.resolve(import.meta.dirname, "../..", document));
    for (const term of [
      escalate,
      "policy digest",
      "findings",
      "/release-hold",
      "changes-requested",
    ]) {
      assert.ok(text.includes(term), term);
    }
  });
}

function mockGit(t) {
  const mock = t.mock.method(childProcess, "spawnSync", (cmd, args) => {
    assert.equal(cmd, "git");
    if (args[0] === "show")
      return { status: 0, stdout: `jobs:\n  review:\n    uses: ${SHARED_REVIEW}\n` };
    if (args[0] === "ls-tree") return { status: 0, stdout: "unchanged" };
    if (["cat-file", "merge-base"].includes(args[0])) return { status: 0 };
    if (args.includes("diff")) return { status: 0, stdout: Buffer.alloc(0) };
    throw new Error(args.join(" "));
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

for (const [code, security] of [
  [pass, escalate],
  [escalate, pass],
  [escalate, escalate],
  [pass, pass],
]) {
  test(`unlabeling reuses code=${code} and security=${security} with proof for both gates`, async (t) => {
    mockGit(t);
    const { env, write, reduce, incrementalPlanFile, reviewStateOutFile } = fixture(t);
    const resolve = (github) =>
      resolveIncrementalReviewState({ github, context, core: { setOutput() {} }, env });
    await resolve(githubFor([]));
    write("code", code);
    write("security", security);
    const held = await reduce();
    assert.equal(held.pipelineOutcome, hold);
    const state = json(reviewStateOutFile);
    const body = withReviewHoldRecord({
      body: held.body,
      hold: { sha: headSha, labelEventId: "17" },
    });
    const sticky = { user: bot, body, updated_at: heldAt };
    const github = githubFor([sticky, receipt], state);
    await collectOwnerReleaseEvidence({ github, context, env });
    const ownerRelease = json(env.OWNER_RELEASE_OUT);
    write("security", escalate, "A new error that the owner never saw");
    const withoutRelease = await reduce({ ownerRelease: { ...ownerRelease, comments: [] } });
    assert.ok(withoutRelease.body.includes(command));
    const fresh = await reduce({ ownerRelease });
    assert.equal(fresh.pipelineOutcome, hold);
    assert.ok(fresh.mergeRiskHold);
    assert.ok(fresh.body.includes(command));
    await resolve(github);
    const flags = handlePrPlanStages(env);
    for (const job of ["code-review", "security-review", "spec-verify", "semantic-classifier"]) {
      assert.ok(flags.includes(`run-${job}=false`), job);
    }
    const replay = {
      runId: runId + 1,
      ownerRelease,
      runCodeReview: false,
      runSecurityReview: false,
      structuredOutputsDir: "",
      semanticClassifier: JSON.parse(/semantic-classifier-json=(.*)/u.exec(flags)[1]),
    };
    const result = await reduce(replay);
    assert.equal(result.pipelineOutcome, pass);
    assert.equal(result.securityVerdict, security);
    assert.equal(result.codeVerdict, code);
    assert.deepEqual(result.findingsSummary, held.findingsSummary);
    if (held.findingsSummary.length) assert.ok(result.body.includes(message));
    const proof = {
      repository,
      prNumber,
      headSha,
      baseRef,
      run: { id: replay.runId, run_attempt: attempt },
    };
    assert.equal(passFileRefusal(read(reviewStateOutFile), proof), "");
    assert.equal(
      evaluateVerdictComment({
        comments: [{ ...sticky, body: result.body }],
        headSha,
        botLogin: bot.login,
        botId: bot.id,
      }).status,
      "valid",
    );
    if (code !== pass || security !== escalate) return;
    const plan = json(incrementalPlanFile);
    const reduceFile = path.join(env.RUNNER_TEMP, "staged.json");
    const staged = {
      ...env,
      OUTPUTS_DIR: path.join(env.RUNNER_TEMP, "release-outputs"),
      REPOSITORY: repository,
      RUN_ID: String(replay.runId),
      RUN_ATTEMPT: String(attempt),
      BASE_SHA: "",
      MERGE_BASE: "",
      CTX_RESULT: success,
      REDUCE_PAYLOAD: reduceFile,
      SUMMARY_FILE: path.join(env.CONTEXT_DIR, "partition-summary.json"),
      INCREMENTAL_PLAN_FILE: incrementalPlanFile,
      REVIEW_STATE_OUT_FILE: reviewStateOutFile,
      POLICY_INPUT_FILE: path.join(env.CONTEXT_DIR, "policy-input.json"),
      SEMANTIC_CLASSIFIER_JSON: JSON.stringify(replay.semanticClassifier),
      OWNER_RELEASE_FILE: env.OWNER_RELEASE_OUT,
      COMMENT_OUT: path.join(env.RUNNER_TEMP, "comment.md"),
    };
    assert.match(handlePrReducePayload(staged), /needs-codex-fallback=false/u);
    assert.equal((await reduce(json(reduceFile))).pipelineOutcome, pass);
    const expectHold = async (overrides) => {
      const blocked = await reduce({ ...replay, ...overrides });
      assert.equal(blocked.pipelineOutcome, hold);
      assert.ok(blocked.mergeRiskHold);
      assert.match(blocked.body, /new commit|newer commit/u);
      assert.ok(!blocked.body.includes(command));
    };
    await expectHold({ ownerRelease: {} });
    await expectHold({
      ownerRelease: { ...ownerRelease, held: { ...ownerRelease.held, commentDigest: "" } },
    });
    await expectHold({
      ownerRelease: {
        ...ownerRelease,
        comments: [{ ...ownerRelease.comments[1], authorId: bot.id }],
      },
    });
    await expectHold({
      semanticClassifier: { ...replay.semanticClassifier, replayPolicyDigest: "" },
    });
    await expectHold({ baseSha: headSha });
    await expectHold({ policyDigest: "c".repeat(64) });
    await expectHold({ incrementalPlanFile: "" });
    await expectHold({ runSecurityReview: true, structuredOutputsDir: env.RUNNER_TEMP });
    await expectHold({ structuredOutputsDir: env.RUNNER_TEMP });
    await expectHold({ reviewStateOutFile: "" });
    await expectHold({ ownerRelease: { ...ownerRelease, comments: [] } });
    for (const change of [
      { head_sha: baseSha },
      { policy_digest: "e".repeat(64) },
      { run_attempt: 2 },
      { security_review: { ...state.security_review, verdict: hold } },
      { coverage_complete: false },
      { code_review: { ...state.code_review, verdict: "changes-requested" } },
    ]) {
      await expectHold({
        incrementalPlanFile: "",
        incrementalPlan: { ...plan, heldReview: { ...state, ...change } },
      });
    }
    await resolve(
      githubFor(
        [{ ...sticky, body: body.replace(message, "Something different") }, receipt],
        state,
      ),
    );
    assert.equal(json(incrementalPlanFile).heldReview, null);
    await expectHold({});
    await resolve(githubFor([sticky, receipt]));
    await expectHold({});
  });
}
