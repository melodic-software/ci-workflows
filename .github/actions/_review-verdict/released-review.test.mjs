import assert from "node:assert/strict";
import test from "node:test";

import { CODEX_FALLBACK_PROVENANCE, reducePrPipelineVerdicts } from "#automation-core";
import { sha256Hex } from "#automation-core/runtime";

import { matchesHeldReview, passFileRefusal, reviewId } from "./pass-file.mjs";
import { evaluateVerdictComment } from "./verdict-schema.mjs";

const carried = "carried-forward:0123456789ab";
const escalation = "escalate";
const refused = "not_pass";
const requested = "changes-requested";
const failure = "fail";
const headSha = "a".repeat(40);
const repository = "acme/widgets";
const run = { id: 200, run_attempt: 1 };
const prNumber = 42;
const baseRef = "main";
const bot = { login: "melodic-automation-lanes[bot]", type: "Bot", id: 123 };
const partitionId = "partition-01";
const stage = (verdict, findings = []) => ({
  verdict,
  provenance: "",
  findings_count: findings.length,
  partitions: [{ partition_id: partitionId, verdict, findings, provenance: "primary" }],
});
const held = {
  schema_version: 2,
  repository,
  pr_number: prNumber,
  run_id: 100,
  run_attempt: 1,
  head_sha: headSha,
  policy_digest: "b".repeat(64),
  base_ref: baseRef,
  base_sha: "b".repeat(40),
  merge_base: "b".repeat(40),
  coverage_complete: true,
  unseen_files: [],
  code_review: stage("pass"),
  security_review: stage(escalation, [{ severity: "error", message: "Ask the owner." }]),
  held: { specStatus: "skip" },
};
const released = reviewId(held);
const passFile = { ...held, run_id: run.id, released, comment_digest: "c".repeat(64) };
const refusal = (file, isDependabot = false) =>
  passFileRefusal(JSON.stringify(file), {
    repository,
    run,
    prNumber,
    headSha,
    baseRef,
    isDependabot,
  });

test("the pass file permits only the exact released escalation, never a Dependabot exception", () => {
  assert.equal(refusal(passFile), "");
  assert.ok(refusal(passFile, true));
  assert.ok(refusal({ ...passFile, released: undefined }));
  assert.ok(refusal({ ...passFile, comment_digest: undefined }));
  const withNewDigest = (change) => {
    const state = { ...held, ...change };
    const proof = reviewId(state);
    return { ...passFile, ...state, run_id: run.id, released: proof };
  };
  for (const verdict of ["skip", "hold", failure, requested]) {
    assert.ok(refusal(withNewDigest({ security_review: stage(verdict) })));
    assert.ok(refusal(withNewDigest({ code_review: stage(verdict) })));
  }
  assert.ok(refusal(withNewDigest({ held: { specStatus: failure } })));
  assert.ok(
    refusal(withNewDigest({ security_review: { ...held.security_review, findings_count: null } })),
  );
  assert.ok(
    refusal(withNewDigest({ security_review: { ...held.security_review, partitions: [] } })),
  );
  assert.ok(refusal({ ...passFile, security_review: stage(failure) }));
  assert.ok(refusal({ ...passFile, code_review: stage(requested) }));
  for (const partition_id of [undefined, "", "other"]) {
    const part = { ...held.security_review.partitions[0], partition_id };
    assert.ok(
      refusal(withNewDigest({ security_review: { ...held.security_review, partitions: [part] } })),
    );
  }
  assert.ok(refusal(withNewDigest({ security_review: stage("pass") })));
  assert.ok(refusal({ ...passFile, security_review: stage(escalation, [{ message: "Other" }]) }));
});

test("a trusted pass comment must identify the released review to answer an escalation", () => {
  const evaluate = (extra, security = escalation, user = bot, options = {}) => {
    const body = [
      "<!-- automation-review-pull-request -->",
      `<!-- automation-review-pull-request:v1 sha=${headSha} outcome=pass code=pass code_findings=0 security=${security} security_findings=1 ${extra} -->`,
    ].join("\n");
    return evaluateVerdictComment({
      headSha,
      botId: bot.id,
      botLogin: bot.login,
      comments: [{ user, body }],
      ...options,
    }).status;
  };
  const proof = `released=${released}`;
  assert.equal(evaluate(proof), "valid");
  const withCache = `${proof} code_provenance=${carried}`;
  assert.equal(evaluate(withCache), "valid");
  assert.equal(evaluate(withCache, escalation, bot, { allowCarriedForward: false }), refused);
  assert.equal(evaluate(proof, escalation, bot, { isDependabot: true }), refused);
  assert.equal(evaluate(`${proof} code_provenance=degraded-deterministic`), refused);
  assert.equal(evaluate("ownerReleased=true"), refused);
  assert.equal(evaluate("released=bad"), refused);
  for (const verdict of ["hold", failure, requested]) {
    assert.equal(evaluate(proof, verdict), refused);
  }
  assert.equal(evaluate(proof, escalation, { ...bot, type: "User" }), "missing");
});

test("dotfiles#2789 f5c05196 keeps the same proof across a policy change", () => {
  const mergeBase = "5cd7910ca9fa43f19997ab4f2b1cdf4396329603";
  const state = {
    ...held,
    repository: "melodic-software/dotfiles",
    pr_number: 2789,
    run_id: 52207813298,
    head_sha: "f5c051961e872d064f8bf864b4a08119513e7989",
    base_sha: mergeBase,
    merge_base: mergeBase,
    policy_digest: "57e92921a3d39f75c204e149c1f757e639b7a4827d32f5c0e242253ce1b0fa53",
    comment_digest: sha256Hex("shown"),
  };
  const binding = {
    repository: state.repository,
    prNumber: state.pr_number,
    headSha: state.head_sha,
    baseRef,
    baseSha: mergeBase,
    mergeBase,
    policyDigest: "ac349e83b0d0f3d3a603b337877d2fabae1ccaad42b7f7a680bd005f003ddeaa",
  };
  const evidence = { review: reviewId(state), commentDigest: state.comment_digest };
  assert.ok(matchesHeldReview(state, evidence, binding));
  assert.equal(reviewId({ ...state, policy_digest: binding.policyDigest }), evidence.review);
  for (const change of [{ repository }, { prNumber }, { headSha }, { mergeBase: headSha }]) {
    assert.ok(!matchesHeldReview(state, evidence, { ...binding, ...change }));
  }
});

test("a different merge base must have the identical Git tree for the same head", () => {
  const tree = "f".repeat(40);
  const state = { ...held, merge_base_tree: tree, comment_digest: passFile.comment_digest };
  const evidence = { review: reviewId(state), commentDigest: state.comment_digest };
  const binding = { repository, prNumber, baseRef, headSha, mergeBase: "e".repeat(40) };
  const matches = (mergeBaseTree) =>
    matchesHeldReview(state, evidence, { ...binding, mergeBaseTree });
  assert.ok(matches(tree));
  assert.ok(!matches(undefined));
  assert.ok(!matches(headSha));
});

test("only clean cached partitions can accompany an escalation", () => {
  const part = { ...held.code_review.partitions[0], partition_id: "partition-02" };
  const cached = { ...part, provenance: carried };
  const append = (stage, extra) => ({ ...stage, partitions: [...stage.partitions, extra] });
  const check = (change) => {
    const state = {
      ...held,
      code_review: append(held.code_review, { ...cached, ...change }),
      security_review: append(held.security_review, part),
    };
    return refusal({ ...passFile, ...state, run_id: run.id, released: reviewId(state) });
  };
  assert.equal(check({}), "");
  assert.ok(check({ verdict: escalation }));
  assert.ok(check({ partition_id: partitionId }));
  assert.ok(check({ provenance: "carried-forward:unknown" }));
});

test("release preserves the clean Codex count without another Codex review", () => {
  const result = reducePrPipelineVerdicts({
    ctxResult: "success",
    headSha,
    stage: "all",
    partitions: [{ id: "01", partitionId }],
    ownerRelease: { valid: true, matchedSha: headSha, reason: "approved" },
    heldReview: {
      ...held,
      code_review: { ...held.code_review, provenance: CODEX_FALLBACK_PROVENANCE },
    },
  });
  assert.equal(result.pipelineOutcome, "pass");
  assert.equal(result.codeFindingsCount, 0);
});
