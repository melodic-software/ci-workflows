import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  buildReviewNonPassStateArtifactName,
  DOCS_ONLY_LOW_RISK_REASON,
  formatCarriedForwardProvenance,
  RESOLVE_CONTEXT_CHECK_NAME,
  REVIEW_CALLER_PATH,
} from "#automation-core";
import { REVIEW_STATUS_TEXT } from "#automation-core/code-hosting";
import { sha256Hex } from "#automation-core/runtime";

import { passFileRefusal, SHARED_REVIEW } from "../actions/_review-verdict/pass-file.mjs";
import {
  reviewStatus,
  withReviewStatuses,
} from "../actions/_review-verdict/review-status-fixture.mjs";
import { executeCommandAsync } from "../actions/run-automation-core/cli.ts";
import { withEnv } from "../actions/run-automation-core/test-helpers.ts";
import { withReviewHoldRecord } from "./automation-pr-review-holds.mjs";
import { resolveIncrementalReviewState } from "./automation-pr-review-state.mjs";
import { collectOwnerReleaseEvidence } from "./collect-owner-release.mjs";
import { listAttemptJobs, mockReviewGit, stageReviewContext } from "./review-file-fixtures.cjs";
import { handlePrPlanStages } from "./stage-pr-policy.mjs";
import { handlePrReducePayload } from "./stage-pr-verdicts.mjs";
import { makeTemporaryDirectory } from "./temporary-directories.cjs";
import { LISTED_PERSON, STANDARDS_DIR } from "./trusted-list-fixture.cjs";
import { zipOf } from "./zip-fixtures.cjs";

const repo = { owner: "melodic-software", repo: "dotfiles" };
const repository = `${repo.owner}/${repo.repo}`;
const headSha = "ddfb9a5b7e0298fdcc874599ba17461c3f972965";
const baseSha = "7dce08e2d910410c5f9c9be5a4a2277a916afbc0";
const holdTip = "0a7bfe9e696f7bbf1754b4cf407f7404ca0228c5";
const holdPolicy = "8b49d0ba78b65f6ddd649c6ddb72fc5864aafd3f4e831bd87f6a8fcc17d9bc08";
const releasePolicy = "e4ba2767c7a13eb6211b38099df120fb8fad878a0041884c7989c020082d25e1";
const disabled = JSON.stringify({ enabled: false });
const releaseId = 52215201618;
const headRef = "feature";
const baseRef = "main";
const prNumber = 2789;
const runId = 52214490568;
const attempt = 1;
const contextArtifact = `automation-pr-context-${prNumber}-${attempt}`;
const bot = { id: 99, login: "melodic-automation-lanes[bot]", type: "Bot" };
const owner = { id: LISTED_PERSON.databaseId, login: LISTED_PERSON.login, type: "User" };
const offer = `To release commit \`${headSha.slice(0, 7)}\``;
const heldAt = "2026-12-25T10:00:00Z";
const releasedAt = "2026-12-25T12:00:00Z";
const labelEvent = (event, created_at, more = {}) => ({
  event,
  label: { name: "needs-human" },
  actor: owner,
  created_at,
  ...more,
});
const statusAt = (text) => reviewStatus(text, { runId, writtenAt: heldAt });
const offeredHold = statusAt(REVIEW_STATUS_TEXT.heldUntilLabelRemoval);
const holdStatusOf = (body) => {
  if (!body) return [];
  return [body.includes(offer) ? offeredHold : statusAt(REVIEW_STATUS_TEXT.held)];
};
const added = labelEvent("labeled", heldAt, { actor: bot });
const removed = labelEvent("unlabeled", releasedAt);
const files = ["app.ts"];
const message = "The application now sends data outside the organization.";
const success = "success";
const pass = "pass";
const escalate = "escalate";
const hold = "hold";
const coverage = "full";
const partition = {
  id: "01",
  partitionId: "partition-01",
  contentHash: "d".repeat(64),
  requiredFilesReviewed: files,
};
const unseen = { filename: "image.png" };
const summary = { coverage_mode: coverage, unseen_files: [], partitions: [partition] };
const all = "all";
const context = {
  repo,
  eventName: "pull_request",
  payload: { action: "unlabeled", label: { name: "needs-human" } },
};
const read = (file) => fs.readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const data = (result) => async () => ({ data: result });

function githubFor(comments, state, options) {
  const source = { full_name: repository };
  const run = {
    id: runId,
    run_attempt: attempt,
    status: "completed",
    conclusion: options.conclusion ?? success,
    event: "workflow_run",
    display_title: headSha,
    head_branch: baseRef,
    head_sha: holdTip,
    path: REVIEW_CALLER_PATH,
    head_repository: source,
    repository: source,
    referenced_workflows: [{ path: SHARED_REVIEW }],
  };
  const check = {
    app: { slug: "github-actions" },
    conclusion: success,
    name: RESOLVE_CONTEXT_CHECK_NAME,
    head_sha: run.head_sha,
    details_url: `https://github.com/${repository}/actions/runs/${runId}/job/1`,
  };
  const pull = {
    headRefName: headRef,
    baseRef: { target: { oid: holdTip } },
    baseRefName: baseRef,
    baseChanges: { nodes: options.baseChanges ?? [] },
  };
  const name = buildReviewNonPassStateArtifactName(prNumber, runId, attempt);
  return {
    request: withReviewStatuses((sha) => (sha === headSha ? options.statuses : [])),
    graphql: async () => ({ repository: { pullRequest: pull, pullRequests: { nodes: [pull] } } }),
    rest: {
      issues: {
        listComments: data(comments),
        listEvents: data(options.labelEvents ?? [added, removed]),
      },
      pulls: { listReviews: data(options.reviews ?? []) },
      checks: { listForRef: data({ check_runs: [check] }) },
      actions: {
        listWorkflowRunsForRepo: options.unreadableRuns
          ? () => Promise.reject(Object.assign(new Error("Forbidden"), { status: 403 }))
          : data({ workflow_runs: state ? [run] : [] }),
        listJobsForWorkflowRunAttempt: listAttemptJobs,
        listWorkflowRunArtifacts: data({ artifacts: [{ name, id: 1 }] }),
        downloadArtifact: data(zipOf("review-state.json", JSON.stringify(state ?? {}))),
      },
    },
  };
}

function fixture(t, options = {}) {
  if (!options.unreadableCriteria)
    mockReviewGit(t, { ...options, headSha, baseSha, holdTip, workflow: SHARED_REVIEW });
  const tmp = makeTemporaryDirectory("held-review-");
  const ctx = path.join(tmp, "pr-context");
  fs.mkdirSync(ctx);
  stageReviewContext(ctx, options);
  const policyInputFile = path.join(ctx, "policy-input.json");
  save(policyInputFile, {
    ...json(policyInputFile),
    files: files.map((filename) => ({ filename })),
  });
  const env = {
    EVENT_NAME: options.event,
    GITHUB_WORKSPACE: tmp,
    RUNNER_TEMP: tmp,
    CONTEXT_DIR: ctx,
    STANDARDS_DIR,
    PR_NUMBER: String(prNumber),
    HEAD_SHA: headSha,
    BASE_SHA: baseSha,
    MERGE_BASE: baseSha,
    BASE_REF: baseRef,
    GITHUB_HEAD_REF: headRef,
    STAGE: all,
    CODE_INCREMENTAL_CONFIG: options.incremental ?? disabled,
    SEC_INCREMENTAL_CONFIG: options.incremental ?? disabled,
    CODE_EN: "true",
    SEC_EN: "true",
    SPEC_EN: "true",
    CLASSIFIER_STAGE_CONFIG: JSON.stringify({ enabled: true }),
    OWNER_RELEASE_OUT: path.join(tmp, "evidence.json"),
  };
  const incrementalPlanFile = path.join(ctx, "incremental-plan.json");
  const summaryFile = path.join(ctx, "partition-summary.json");
  const reviewStateOutFile = path.join(tmp, "review-state.json");
  const commentOutFile = path.join(tmp, "comment.md");
  fs.writeFileSync(path.join(tmp, "pr-raw.tsv"), "");
  const write = (lane, verdict, { text = message, mode = coverage, severity } = {}) => {
    const level = severity ?? (verdict === pass ? "" : "error");
    const findings = level ? [{ severity: level, path: files[0], line: 2, message: text }] : [];
    const file = `automation-structured-output-${lane}-review-p${partition.id}-primary-1.json`;
    save(path.join(tmp, file), {
      head_sha: headSha,
      partition_id: partition.partitionId,
      coverage_mode: mode,
      files_reviewed: files,
      verdict,
      findings,
    });
  };
  const reduce = async (overrides = {}) => {
    const input = {
      command: "reduce-pr-verdicts",
      payload: {
        repository,
        prNumber,
        runId,
        runAttempt: attempt,
        headSha,
        baseSha: holdTip,
        policyDigest: holdPolicy,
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
        incrementalPlan: { releasable: true },
        incrementalPlanFile,
        reviewStateOutFile,
        commentOutFile,
        artifactOutFile: path.join(tmp, "report.md"),
        ...overrides,
      },
    };
    const trust = { STANDARDS_DIR: env.STANDARDS_DIR, TRUSTED_ACTORS_PATH: undefined };
    const { outputs } = await withEnv(trust, () => executeCommandAsync(input));
    return { ...JSON.parse(outputs["result-json"]), body: read(commentOutFile) };
  };
  const resolve = async (body, state, currentSummary = summary, statuses = holdStatusOf(body)) => {
    save(summaryFile, currentSummary);
    const sticky = { user: bot, body, updated_at: heldAt };
    const github = githubFor([sticky], state, { ...options, statuses });
    await collectOwnerReleaseEvidence({ github, context, env });
    const logged = [];
    const core = { setOutput() {}, info: (line) => logged.push(line) };
    await resolveIncrementalReviewState({ github, context, core, env });
    const flags = handlePrPlanStages(env);
    const reduceFile = path.join(tmp, "staged.json");
    const publishDir = path.join(tmp, "publish");
    const artifactsDir = path.join(publishDir, "review-artifacts");
    const publishedContext = path.join(publishDir, "pr-context");
    fs.rmSync(publishDir, { recursive: true, force: true });
    fs.cpSync(
      ctx,
      options.hasStageArtifact ? path.join(artifactsDir, contextArtifact) : artifactsDir,
      { recursive: true },
    );
    const staged = {
      ...env,
      OUTPUTS_DIR: path.join(tmp, "release-outputs"),
      REPOSITORY: repository,
      RUN_ID: String(releaseId),
      RUN_ATTEMPT: String(attempt),
      MERGE_BASE: "",
      POLICY_DIGEST: releasePolicy,
      CTX_RESULT: success,
      RUN_CODE: String(flags.includes("run-code-review=true")),
      RUN_SEC: String(flags.includes("run-security-review=true")),
      REDUCE_PAYLOAD: reduceFile,
      ARTIFACTS_DIR: artifactsDir,
      CONTEXT_ARTIFACT: contextArtifact,
      SUMMARY_FILE: path.join(publishedContext, path.basename(summaryFile)),
      INCREMENTAL_PLAN_FILE: path.join(publishedContext, path.basename(incrementalPlanFile)),
      REVIEW_STATE_OUT_FILE: reviewStateOutFile,
      POLICY_INPUT_FILE: policyInputFile,
      SEMANTIC_CLASSIFIER_JSON: /semantic-classifier-json=(.*)/u.exec(flags)[1],
      OWNER_RELEASE_FILE: env.OWNER_RELEASE_OUT,
      COMMENT_OUT: commentOutFile,
    };
    const fallback = handlePrReducePayload(staged);
    return { flags, fallback, logged, replay: json(reduceFile), plan: json(incrementalPlanFile) };
  };
  return { tmp, env, reduce, write, resolve, reviewStateOutFile };
}

const baseChanges = [{ __typename: "BaseRefChangedEvent" }];
for (const [reason, options] of [
  ["truncated files", { filesTruncated: true }],
  ["truncated commits", { commitsTruncated: true }],
  ["unreadable head criteria", { unreadableCriteria: true }],
  ["a changed base", { baseChanges }],
  ["a dispatched review", { event: "workflow_dispatch" }],
  ["a changed review workflow", { ownCaller: "changed" }],
  ["runs that may not be read", { unreadableRuns: true }],
]) {
  test(`no escalation release for ${reason}`, async (t) => {
    const { resolve, write, reduce, reviewStateOutFile } = fixture(t, options);
    const { plan } = await resolve();
    write("code", pass);
    write("security", escalate);
    const held = await reduce();
    assert.equal(held.pipelineOutcome, hold);
    assert.doesNotMatch(held.body, /to release commit|push/iu);
    assert.match(held.body, /cannot be released.*`needs-human`.*by hand/iu);
    assert.ok(!json(reviewStateOutFile).held);
    assert.equal(plan.releasable, false);
  });
}

for (const hasStageArtifact of [false, true]) {
  test(`a release run finds its plan when a stage artifact exists: ${hasStageArtifact}`, async (t) => {
    const { resolve, write, reduce, reviewStateOutFile } = fixture(t, { hasStageArtifact });
    write("code", pass);
    write("security", escalate);
    const held = await reduce();
    const { replay } = await resolve(held.body, json(reviewStateOutFile));
    assert.equal(json(replay.incrementalPlanFile).heldReview.run_id, runId);
    assert.equal((await reduce(replay)).pipelineOutcome, pass);
    const moved = await reduce({ ...replay, mergeBase: headSha });
    assert.equal(moved.pipelineOutcome, hold);
    assert.match(moved.body, /could not be released: the merge base changed/u);
  });
}

test("a held run that ended in failure can be released", async (t) => {
  const { resolve, write, reduce, reviewStateOutFile } = fixture(t, { conclusion: "failure" });
  assert.equal((await resolve()).plan.releasable, true);
  write("code", pass);
  write("security", escalate);
  const held = await reduce();
  const { replay } = await resolve(held.body, json(reviewStateOutFile));
  assert.equal((await reduce(replay)).pipelineOutcome, pass);
});

test("old, missing and mismatched proof start a normal review that can clear a rule hold", async (t) => {
  const { resolve, write, reduce, reviewStateOutFile } = fixture(t);
  write("code", pass);
  write("security", escalate);
  const held = await reduce();
  const state = json(reviewStateOutFile);
  write("security", pass, { severity: "warning" });
  const partly = { ...summary, unseen_files: [unseen] };
  for (const [body, prior, current, refusal] of [
    [held.body, undefined, summary, ""],
    [held.body, state, partly, "not reused: not every changed file"],
    [
      held.body.replace(message, "Other finding"),
      state,
      summary,
      "not reused: the review comment differs",
    ],
  ]) {
    const { plan, replay, logged } = await resolve(body, prior, current);
    assert.ok(!Object.hasOwn(plan, "heldReview"));
    assert.ok(logged.join().includes(refusal));
    assert.ok(replay.runCodeReview && replay.runSecurityReview);
    const fresh = await reduce({ ownerRelease: replay.ownerRelease });
    assert.ok(fresh.ownerReleased);
    assert.equal(fresh.pipelineOutcome, pass);
  }
  for (const severity of ["error", "warning"]) {
    write("security", escalate, { severity, text: "A new finding" });
    const fresh = await reduce({ ownerRelease: (await resolve(held.body)).replay.ownerRelease });
    assert.match(fresh.body, /A new finding/u);
    if (severity === "warning") {
      assert.equal(fresh.pipelineOutcome, pass);
      assert.match(fresh.body, /advisory pass/iu);
      assert.ok(!fresh.body.includes(offer));
      continue;
    }
    assert.equal(fresh.pipelineOutcome, hold);
    assert.ok(fresh.mergeRiskHold && fresh.body.includes(offer));
    const renewed = await resolve(fresh.body, json(reviewStateOutFile));
    assert.equal(renewed.plan.heldReview.security_review.verdict, escalate);
    assert.equal((await reduce(renewed.replay)).pipelineOutcome, pass);
  }
});

test("a review with partial coverage holds without offering a release", async (t) => {
  const { write, reduce } = fixture(t);
  const mode = "risk-prioritized";
  for (const lane of ["code", "security"]) write(lane, pass, { mode });
  const partial = await reduce({ partitionSummary: { ...summary, coverage_mode: mode } });
  assert.equal(partial.pipelineOutcome, hold);
  assert.ok(!partial.body.includes(offer));
  assert.match(partial.body, /push|split/iu);
});

test("a shortened finding binds the comment and points to the whole review", async (t) => {
  const { resolve, write, reduce, reviewStateOutFile } = fixture(t);
  write("code", pass);
  const longFinding = message.repeat(15);
  write("security", escalate, { text: longFinding });
  const { body } = await reduce();
  assert.match(body, /\(cut\)/u);
  const state = json(reviewStateOutFile);
  assert.equal(state.comment_digest, sha256Hex(body));
  assert.equal(state.release_offered, true);
  assert.equal(state.security_review.partitions[0].findings[0].message, longFinding);
  assert.ok(body.includes(offer));
  assert.ok(
    body.includes(`](https://github.com/${repository}/actions/runs/${runId}/attempts/${attempt})`),
  );
  assert.match(body, /whole review|all findings/iu);
  write("security", escalate);
  const incomplete = await reduce({ partitionSummary: { ...summary, unseen_files: [unseen] } });
  assert.doesNotMatch(incomplete.body, /to release commit|remove.*needs-human/iu);
  assert.match(incomplete.body, /split the change/iu);
  const { replay } = await resolve(body, state);
  assert.equal((await reduce(replay)).pipelineOutcome, pass);
});

const riskHold = { status: hold, reason: "merge risk: this makes a merge rule looser" };
for (const [how, labelEvents, expected] of [
  ["the owner removes the label", [added, removed], pass],
  ["the owner removes the label twice", [added, removed, added, removed], pass],
  ["the label is still there", [added], hold],
  ["the label came back later", [removed, labelEvent("labeled", "2026-12-25T13:00:00Z")], hold],
  ["the bot removes the label", [added, { ...removed, actor: bot }], hold],
  ["an app removes the label", [added, { ...removed, performed_via_github_app: { id: 1 } }], hold],
  ["the owner removed it before the hold", [labelEvent("unlabeled", "2026-12-25T09:00:00Z")], hold],
  ["another label is removed", [added, { ...removed, label: { name: "needs-session" } }], hold],
]) {
  for (const [cause, security, risk] of [
    ["an escalation", escalate, {}],
    ["a merge-risk hold", pass, { semanticClassifierOutcome: riskHold }],
  ]) {
    test(`${cause} leads to ${expected} when ${how}`, async (t) => {
      const { resolve, write, reduce, reviewStateOutFile } = fixture(t, { labelEvents });
      write("code", pass);
      write("security", security);
      const { body } = await reduce(risk);
      const { plan, replay } = await resolve(body, json(reviewStateOutFile));
      const isReleased = expected === pass;
      assert.equal(Boolean(plan.heldReview), isReleased);
      const again = { ownerRelease: replay.ownerRelease, ...risk };
      const next = await reduce(isReleased ? replay : again);
      assert.equal(next.ownerReleased, isReleased);
      assert.equal(next.pipelineOutcome, expected);
    });
  }
}

for (const [what, security, change, isCarried] of [
  ["carries both reviews forward after a merge-risk hold", pass, {}, true],
  ["reviews again after an escalation", escalate, {}, false],
  ["reviews again under another review policy", pass, { policy_digest: holdPolicy }, false],
  ["reviews again from another merge base", pass, { merge_base: holdTip }, false],
]) {
  test(`a rerun with the label still set ${what}`, async (t) => {
    const incremental = JSON.stringify({
      enabled: true,
      partitionCache: true,
      carryForwardSecurityOnNonSensitiveDelta: true,
    });
    const { resolve, write, reduce, reviewStateOutFile } = fixture(t, {
      labelEvents: [added],
      incremental,
    });
    const { plan: first } = await resolve();
    write("code", pass);
    write("security", security);
    const { policyDigest } = first;
    const { body } = await reduce({
      policyDigest,
      incrementalPlan: first,
      semanticClassifierOutcome: riskHold,
    });
    const state = json(reviewStateOutFile);
    assert.ok(state.held);
    const { plan } = await resolve(body, { ...state, ...change });
    assert.ok(!plan.heldReview);
    assert.deepEqual(plan.cachedCodePartitionIds, isCarried ? [partition.partitionId] : []);
    assert.equal(Boolean(plan.securityCarriedForward), isCarried);
  });
}

test("a changed review rule is held when the merge-risk check gave no answer", async (t) => {
  const { write, reduce } = fixture(t);
  write("code", pass);
  write("security", pass);
  const outcomeOf = async (semanticClassifier, more) =>
    (await reduce({ semanticClassifier, ...more })).pipelineOutcome;
  for (const mode of ["off", "advisory", "enforcing"]) {
    assert.equal(await outcomeOf({ run: false, mode, policySelfEdit: true }), hold);
    assert.equal(await outcomeOf({ run: true, mode, policySelfEdit: true }), hold);
    assert.equal(await outcomeOf({ run: false, mode, policySelfEdit: false }), pass);
  }
});

test("an accepted release is still known in the next review but does not clear a new escalation", async (t) => {
  const { resolve, write, reduce, reviewStateOutFile } = fixture(t);
  write("code", pass);
  write("security", escalate);
  const held = await reduce();
  const { replay } = await resolve(held.body, json(reviewStateOutFile));
  const accepted = await reduce(replay);
  assert.match(accepted.body, / release=accepted/u);
  const passed = statusAt(REVIEW_STATUS_TEXT.passed);
  const again = await resolve(accepted.body, undefined, summary, [passed, offeredHold]);
  const next = await reduce({ ownerRelease: again.replay.ownerRelease });
  assert.equal(next.ownerReleased, true);
  assert.equal(next.pipelineOutcome, hold);
  const without = await resolve(accepted.body, undefined, summary, [passed]);
  assert.equal(without.replay.ownerRelease.labelRemoval, undefined);
});

test("an accepted release survives a review of the same commit that fails", async (t) => {
  const { resolve, write, reduce, reviewStateOutFile } = fixture(t);
  write("code", pass);
  write("security", escalate);
  const held = await reduce();
  const { replay } = await resolve(held.body, json(reviewStateOutFile));
  const failed = await reduce({ ownerRelease: replay.ownerRelease, ctxResult: "failure" });
  assert.equal(failed.pipelineOutcome, "fail");
  const statuses = [statusAt(REVIEW_STATUS_TEXT.failed), offeredHold];
  const again = await resolve(failed.body, undefined, summary, statuses);
  assert.equal((await reduce({ ownerRelease: again.replay.ownerRelease })).ownerReleased, true);
});

test("an approval leaves no accepted release behind", async (t) => {
  const approval = { user: owner, state: "APPROVED", commit_id: headSha, submitted_at: releasedAt };
  const { resolve, write, reduce, reviewStateOutFile } = fixture(t, { reviews: [approval] });
  write("code", pass);
  write("security", escalate);
  const held = await reduce();
  const { replay } = await resolve(held.body, json(reviewStateOutFile));
  const approved = await reduce(replay);
  assert.equal(approved.ownerReleased, true);
  assert.equal(approved.pipelineOutcome, pass);
  assert.doesNotMatch(approved.body, /release=accepted/u);
});

test("removing the label from a hold that offers no release only starts a new review", async (t) => {
  const { resolve, write, reduce } = fixture(t, {
    labelEvents: [added, removed],
    filesTruncated: true,
  });
  await resolve();
  write("code", pass);
  write("security", escalate);
  const held = await reduce();
  assert.ok(!held.body.includes(offer));
  const { plan, replay } = await resolve(held.body);
  assert.ok(!plan.heldReview);
  assert.equal(replay.ownerRelease.labelRemoval, undefined);
  const next = await reduce({ ownerRelease: replay.ownerRelease });
  assert.equal(next.ownerReleased, false);
  assert.equal(next.pipelineOutcome, hold);
});

const skip = "skip";
const cached = formatCarriedForwardProvenance(baseSha);
for (const [code, security, skipped = false, semanticClassifierOutcome = undefined] of [
  [pass, pass, false, riskHold],
  [cached, pass, false, riskHold],
  [pass, skip, false, riskHold],
  [pass, escalate],
  [pass, escalate, true],
  [escalate, pass],
  [escalate, escalate],
  [escalate, skip],
  [cached, escalate],
]) {
  const risk = semanticClassifierOutcome?.status ?? "none";
  test(`a release reuses code=${code} security=${security} skipPaths=${skipped} risk=${risk}`, async (t) => {
    const { tmp, env, write, resolve, reduce, reviewStateOutFile } = fixture(t);
    if (code !== cached) write("code", code);
    if (security !== skip) write("security", security);
    const partitionSummary = { ...summary, unseen_files: skipped ? [{ ...unseen, skipped }] : [] };
    const held = await reduce({
      semanticClassifierOutcome,
      partitionSummary,
      runCodeReview: code !== cached,
      runSecurityReview: security !== skip,
      securitySkipReason: security === skip ? DOCS_ONLY_LOW_RISK_REASON : "",
      incrementalPlan: {
        releasable: true,
        codeCarriedForward:
          code === cached ? { originSha: baseSha, provenance: cached } : undefined,
      },
    });
    assert.equal(held.pipelineOutcome, hold);
    const state = json(reviewStateOutFile);
    assert.ok(state.comment_digest);
    const body = withReviewHoldRecord({
      body: held.body,
      hold: { sha: headSha, labelEventId: "17" },
    });
    const { flags, fallback, replay, plan } = await resolve(body, state, partitionSummary);
    assert.ok(plan.heldReview);
    const { ownerRelease } = replay;
    for (const job of ["code-review", "security-review", "spec-verify", "semantic-classifier"]) {
      assert.ok(flags.includes(`run-${job}=false`), job);
    }
    assert.match(fallback, /needs-codex-fallback=false/u);
    const result = await reduce(replay);
    assert.equal(result.pipelineOutcome, pass);
    assert.equal(result.securityVerdict, security);
    assert.equal(result.codeVerdict, code === cached ? pass : code);
    assert.deepEqual(result.findingsSummary, held.findingsSummary);
    if (held.findingsSummary.length) assert.ok(result.body.includes(message));
    const run = { id: replay.runId, run_attempt: attempt };
    const proof = { repository, prNumber, headSha, baseRef, run };
    assert.equal(passFileRefusal(read(reviewStateOutFile), proof), "");
    if (skipped || code !== pass || security !== escalate) return;

    for (const [reason, overrides] of [
      ["the review comment differs", { ownerRelease: {} }],
      ["no accepted release", { ownerRelease: { ...ownerRelease, labelRemoval: undefined } }],
      [
        "the review comment differs",
        { ownerRelease: { ...ownerRelease, held: { ...ownerRelease.held, commentDigest: "" } } },
      ],
      ["the merge base changed", { mergeBase: headSha }],
      ["does not cover the whole review", { dependabotTier: "review" }],
      ["the plan of this run holds no held review", { incrementalPlanFile: "" }],
      ["a reviewer ran again", { structuredOutputsDir: tmp }],
      ["a reviewer ran again", { runSecurityReview: true, structuredOutputsDir: tmp }],
      ["the result cannot be stored", { reviewStateOutFile: "" }],
      [
        "its verdicts or partitions do not allow a release",
        {
          partitionSummaryFile: "",
          partitionSummary: { ...summary, partitions: [{ ...partition, partitionId: "other" }] },
        },
      ],
      ...[
        ["the head commit changed", { head_sha: baseSha }],
        ["the merge base changed", { merge_base: headSha }],
        ["the newest hold of this commit comes from another review run", { run_id: 1 }],
        ["its verdicts or partitions do not allow a release", { coverage_complete: false }],
      ].map(([reason, change]) => [
        reason,
        {
          incrementalPlanFile: "",
          incrementalPlan: { ...plan, heldReview: { ...state, ...change } },
        },
      ]),
    ]) {
      const blocked = await reduce({ ...replay, ...overrides });
      assert.ok(blocked.holdReasons.join().includes(reason), reason);
      assert.equal(blocked.pipelineOutcome, hold);
      assert.ok(blocked.mergeRiskHold);
      assert.match(blocked.body, /remove .*needs-human/iu);
      assert.ok(!blocked.body.includes(offer));
      assert.doesNotMatch(blocked.body, / released=/u);
    }
    env.STANDARDS_DIR = "";
    const fresh = await resolve(body, state);
    assert.ok(!fresh.plan.heldReview);
    assert.ok(fresh.replay.runCodeReview && fresh.replay.runSecurityReview);
    assert.ok(!(await reduce({ ownerRelease })).ownerReleased);
  });
}
