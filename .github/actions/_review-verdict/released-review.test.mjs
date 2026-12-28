import assert from "node:assert/strict";
import test from "node:test";

import { sha256Hex } from "#automation-core/runtime";

import { passFileRefusal } from "./pass-file.mjs";
import { evaluateVerdictComment } from "./verdict-schema.mjs";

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
const stage = (verdict, findings = []) => ({
  verdict,
  provenance: "",
  findings_count: findings.length,
  partitions: [{ verdict, findings, provenance: "primary" }],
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
  coverage_complete: true,
  unseen_files: [],
  code_review: stage("pass"),
  security_review: stage(escalation, [{ severity: "error", message: "Ask the owner." }]),
  held: { specStatus: "skip" },
};
const released = `${held.run_id}.${held.run_attempt}.${sha256Hex(JSON.stringify(held))}`;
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
    const proof = `${state.run_id}.${state.run_attempt}.${sha256Hex(JSON.stringify(state))}`;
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
  assert.ok(refusal({ ...passFile, policy_digest: "c".repeat(64) }));
  assert.ok(refusal({ ...passFile, security_review: stage(escalation, [{ message: "Other" }]) }));
});

test("a trusted pass comment must identify the released review to answer an escalation", () => {
  const evaluate = (extra, security = escalation, user = bot) => {
    const body = [
      "<!-- automation-review-pull-request -->",
      `<!-- automation-review-pull-request:v1 sha=${headSha} outcome=pass code=pass code_findings=0 security=${security} security_findings=1 ${extra} -->`,
    ].join("\n");
    return evaluateVerdictComment({
      headSha,
      botId: bot.id,
      botLogin: bot.login,
      comments: [{ user, body }],
    }).status;
  };
  const proof = `released=${released}`;
  assert.equal(evaluate(proof), "valid");
  assert.equal(evaluate(`${proof} code_provenance=degraded-deterministic`), refused);
  assert.equal(evaluate("ownerReleased=true"), refused);
  assert.equal(evaluate("released=bad"), refused);
  for (const verdict of ["hold", failure, requested]) {
    assert.equal(evaluate(proof, verdict), refused);
  }
  assert.equal(evaluate(proof, escalation, { ...bot, type: "User" }), "missing");
});
