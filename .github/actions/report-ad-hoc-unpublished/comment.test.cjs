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

async function comments(env) {
  const { runComment } = await import("./comment.mjs");
  const posted = [];
  await runComment({
    env: { GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5", CLOSES_ISSUE: "#7", ...env },
    fetchImpl: async (url, options) => {
      posted.push({ url, body: JSON.parse(options.body).body });
      return { ok: true };
    },
  });
  return posted;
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
    const posted = await comments(commentEnv(outputs));
    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, "https://api.github.com/repos/o/r/issues/7/comments");
    assert.match(posted[0].body, reason);
    assert.match(posted[0].body, /\*\*Left to do:\*\* \S/u);
    assert.match(posted[0].body, /actions\/runs\/5/u);
  });
}

test("a refusal and a run without a reason are commented, and a pushed branch is linked", async () => {
  const [refused] = await comments({ RUN_OUTCOME: "refused", REFUSAL_REASON: "cap-reached" });
  assert.match(refused.body, /cap-reached/u);
  const [silent] = await comments({ RUN_OUTCOME: "failed", BRANCH: "automation/x" });
  assert.match(silent.body, /before it could give a reason/u);
  assert.match(silent.body, /https:\/\/github\.com\/o\/r\/compare\/main\.\.\.automation\/x/u);
});

test("the issue of an artifact reference gets the comment, in this repository only", async () => {
  const [own] = await comments({ CLOSES_ISSUE: "", ISSUE_ARTIFACT_REF: "#9" });
  assert.match(own.url, /issues\/9\/comments$/u);
  assert.deepEqual(await comments({ CLOSES_ISSUE: "", ISSUE_ARTIFACT_REF: "o/other#9" }), []);
  assert.deepEqual(await comments({ PR_NUMBER: "3" }), []);
});

test("a run with nothing to change has no blocked reason and says so", async () => {
  const outputs = await evaluateRun({ output: { ...VERIFIED, status: "clean" }, patch: "" });
  assert.equal(outputs["publish-blocked-reason"], "");
  const [posted] = await comments(commentEnv(outputs));
  assert.match(posted.body, /found nothing to change/u);
});

test("only a run for an issue that published nothing ends red", () => {
  const { jobs } = workflow("ad-hoc-agent.yml");
  const published = jobs["publish-ad-hoc-result"].steps.find(({ name }) =>
    name.startsWith("Fail a run"),
  );
  const refused = jobs["resolve-ad-hoc"].steps.at(-1);
  assert.match(published.run, /exit 1/u);
  assert.match(refused.run, /exit 1/u);
  const fails = (mode, issue, reason) =>
    evaluate(published.if, {
      steps: { publish: { outputs: { "publish-blocked-reason": reason } } },
      needs: { "resolve-ad-hoc": { outputs: { mode, "closes-issue": issue } } },
      inputs: { "issue-artifact-ref": "" },
    });
  assert.equal(fails("draft-pr", "7", "blocked"), true);
  assert.equal(fails("draft-pr", "7", ""), false);
  assert.equal(fails("draft-pr", "", "blocked"), false);
  assert.equal(fails("readonly", "7", "blocked"), false);
  const refuses = (options, shouldRun) =>
    evaluate(refused.if, {
      steps: { prepare: { outputs: { "should-run": shouldRun } } },
      inputs: { mode: "draft-pr", "options-json": options, "issue-artifact-ref": "" },
    });
  assert.equal(refuses('{"closes-issue":"7"}', "false"), true);
  assert.equal(refuses('{"closes-issue":"7"}', "true"), false);
  assert.equal(refuses('{"closes-issue":""}', "false"), false);
  assert.equal(refuses("{}", "false"), false);
});

test("the caller comments with issues: write when a run for an issue ends", () => {
  const job = workflow("on-ad-hoc-agent.yml").jobs["report-unpublished"];
  assert.deepEqual(job.permissions, { contents: "read", issues: "write" });
  const runs = (inputs) =>
    evaluate(job.if, {
      vars: { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" },
      github: { ref: "refs/heads/main", event: { repository: { default_branch: "main" } } },
      inputs: { mode: "draft-pr", closes_issue: "", issue_artifact_ref: "", ...inputs },
    });
  assert.equal(runs({ closes_issue: "7" }), true);
  assert.equal(runs({ issue_artifact_ref: "#7" }), true);
  assert.equal(runs({}), false);
  assert.equal(runs({ closes_issue: "7", mode: "verify" }), false);
  const { outputs } = workflow("ad-hoc-agent.yml").on.workflow_call;
  for (const [, name] of JSON.stringify(job.steps[0].env).matchAll(
    /run-ad-hoc-agent\.outputs\.([a-z-]+)/gu,
  )) {
    assert.ok(outputs[name], name);
  }
});
