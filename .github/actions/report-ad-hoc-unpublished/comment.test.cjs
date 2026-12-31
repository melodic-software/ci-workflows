"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const workflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../../workflows", name), "utf8"));

const PATCH = "diff --git a/src/a.ts b/src/a.ts\n";
const VERIFIED = {
  status: "changes-proposed",
  summary: "Changed a.",
  verification_command: "node --test",
  verification_passed: true,
};

async function evaluateRun({ output = VERIFIED, patch = PATCH, env = {} } = {}) {
  const { evaluateReport } = await import("../run-ad-hoc-agent-ops/report.mjs");
  const root = makeTemporaryDirectory("ad-hoc-comment-");
  fs.writeFileSync(path.join(root, "structured.json"), JSON.stringify(output));
  fs.writeFileSync(path.join(root, "changes.patch"), patch);
  const { baseOutputs } = evaluateReport({
    capability: "custom",
    mode: "draft-pr",
    env: {
      AGENT_OUTCOME: "success",
      STRUCTURED_OUTPUT_PATH: path.join(root, "structured.json"),
      PATCH_PATH: path.join(root, "changes.patch"),
      REPORT_DIR: path.join(root, "report"),
      FINAL_REPORT: "true",
      PUSHED: "true",
      AD_HOC_OPERATION: "publish",
      VALIDATED_PR_TITLE: "",
      ...env,
    },
  });
  return baseOutputs;
}

async function report(env) {
  const { runComment } = await import("./comment.mjs");
  const posted = [];
  const run = runComment({
    env: { GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5", CLOSES_ISSUE: "#7", ...env },
    fetchImpl: async (url, options) => {
      posted.push({ url, body: JSON.parse(options.body).body });
      return { ok: true };
    },
  });
  const isGreen = await run.then(
    () => true,
    () => false,
  );
  return { posted, isGreen };
}

const commentEnv = (outputs) => ({
  RUN_OUTCOME: outputs.outcome,
  BLOCKED_REASON: outputs["publish-blocked-reason"],
  NEXT_STEP: outputs["publish-next-step"],
});

const REASONS = [
  [{ env: { AGENT_OUTCOME: "failure" } }, /agent stage outcome was failure/u],
  [{ output: {} }, /invalid or missing structured output/u],
  [{ output: { ...VERIFIED, status: "skipped" } }, /reported skipped/u],
  [{ output: { ...VERIFIED, status: "findings-reported" } }, /reported findings-reported/u],
  [{ env: { OPEN_PR_LIMIT_REACHED: "true" } }, /open PR cap/u],
  [{ patch: "" }, /exported patch is empty/u],
  [{ output: { ...VERIFIED, verification_passed: false } }, /verification_passed=true/u],
  [{ env: { EXCLUDE_PATHS_JSON: '["src/**"]' } }, /excluded path/u],
  [{ patch: "diff --git broken\n", env: { EXCLUDE_PATHS_JSON: '["x/**"]' } }, /unparsable/u],
  [{ env: { PUSHED: "false", PUSH_RESULT: "failure" } }, /push job failed/u],
  [{ env: { PUSHED: "false" } }, /was not pushed/u],
  [{ env: { MINT_SKIP_STATUS: "skipped-kill-switch" } }, /token mint was skipped/u],
];

for (const [run, reason] of REASONS) {
  test(`an unpublished run comments the reason ${reason.source} and what is left`, async () => {
    const outputs = await evaluateRun(run);
    const { posted, isGreen } = await report(commentEnv(outputs));
    assert.equal(isGreen, false);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, "https://api.github.com/repos/o/r/issues/7/comments");
    assert.match(posted[0].body, reason);
    assert.match(posted[0].body, /\*\*Left to do:\*\* \S/u);
    assert.match(posted[0].body, /actions\/runs\/5/u);
  });
}

test("a refusal and a run without a reason are commented, and a pushed branch is linked", async () => {
  const refused = await report({ RUN_OUTCOME: "refused", REFUSAL_REASON: "cap-reached" });
  assert.match(refused.posted[0].body, /cap-reached/u);
  const silent = await report({ RUN_OUTCOME: "", BRANCH: "automation/x" });
  assert.match(silent.posted[0].body, /before it could give a reason/u);
  assert.deepEqual([refused.isGreen, silent.isGreen], [false, false]);
  assert.match(
    silent.posted[0].body,
    /https:\/\/github\.com\/o\/r\/compare\/main\.\.\.automation\/x/u,
  );
});

test("the issue of an artifact reference gets the comment, in this repository only", async () => {
  const own = await report({ CLOSES_ISSUE: "", ISSUE_ARTIFACT_REF: "#9" });
  assert.match(own.posted[0].url, /issues\/9\/comments$/u);
  const nothing = { posted: [], isGreen: true };
  assert.deepEqual(await report({ CLOSES_ISSUE: "", ISSUE_ARTIFACT_REF: "o/other#9" }), nothing);
  assert.deepEqual(await report({ PR_NUMBER: "3" }), nothing);
});

test("a run with nothing to change has no blocked reason and says so", async () => {
  const outputs = await evaluateRun({ output: { ...VERIFIED, status: "clean" }, patch: "" });
  assert.equal(outputs["publish-blocked-reason"], "");
  const { posted, isGreen } = await report(commentEnv(outputs));
  assert.equal(isGreen, true);
  assert.match(posted[0].body, /found nothing to change/u);
});

test("the caller reports every run that should have opened a pull request", () => {
  const job = workflow("on-ad-hoc-agent.yml").jobs["report-unpublished"];
  assert.deepEqual(job.permissions, { contents: "read", issues: "write" });
  const runs = (mode, result) =>
    evaluate(job.if, { inputs: { mode }, needs: { "run-ad-hoc-agent": { result } } });
  assert.deepEqual([runs("draft-pr", "success"), runs("pr", "failure")], [true, true]);
  assert.deepEqual([runs("draft-pr", "skipped"), runs("verify", "success")], [false, false]);
  const { outputs } = workflow("ad-hoc-agent.yml").on.workflow_call;
  for (const [, name] of JSON.stringify(job.steps[0].env).matchAll(
    /run-ad-hoc-agent\.outputs\.([a-z-]+)/gu,
  )) {
    assert.ok(outputs[name], name);
  }
});
