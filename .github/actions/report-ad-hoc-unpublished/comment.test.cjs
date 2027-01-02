"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const workflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../../workflows", name), "utf8"));

const PATCH = "diff --git a/src/a.ts b/src/a.ts\n";
const VERIFIED = {
  status: "changes-proposed",
  summary: "Changed a.",
  checks: [{ command: "node --test", result: "passed", detail: "" }],
};

const UNVERIFIED = {
  ...VERIFIED,
  checks: [{ command: "node --test", result: "failed", detail: "1 test fails." }],
};

async function storeResult({
  output = VERIFIED,
  mode = "draft-pr",
  patch = PATCH,
  env = {},
  publishError,
} = {}) {
  const { evaluateReport, recordPublishFailure } = await import(
    "../run-ad-hoc-agent-ops/report.mjs"
  );
  const root = makeTemporaryDirectory("ad-hoc-comment-");
  fs.writeFileSync(path.join(root, "structured.json"), JSON.stringify(output));
  fs.writeFileSync(path.join(root, "changes.patch"), patch);
  const { evaluation, reportDir } = evaluateReport({
    capability: "custom",
    mode,
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      AGENT_OUTCOME: "success",
      STRUCTURED_OUTPUT_PATH: path.join(root, "structured.json"),
      PATCH_PATH: path.join(root, "changes.patch"),
      REPORT_DIR: path.join(root, "report"),
      PUSHED: "true",
      AD_HOC_OPERATION: "publish",
      TARGET_BRANCH: "automation/x",
      VALIDATED_PR_TITLE: "",
      ...env,
    },
  });
  if (publishError) recordPublishFailure({ reportDir, evaluation, env: {}, error: publishError });
  return { REPORT_DIR: reportDir };
}

async function report(env) {
  const { runComment } = await import("./comment.mjs");
  const posted = [];
  const run = runComment({
    env: {
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "5",
      OPTIONS_JSON: '{"closes-issue":"#7"}',
      ...env,
    },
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

const REASONS = [
  [{ patch: "", env: { AGENT_OUTCOME: "failure" } }, /agent stage outcome was failure/u],
  [{ patch: "", output: {} }, /invalid or missing structured output/u],
  [{ patch: "", output: { ...VERIFIED, status: "skipped" } }, /reported skipped/u],
  [
    { patch: "", output: { ...VERIFIED, status: "findings-reported" } },
    /reported findings-reported/u,
  ],
  [{ patch: "" }, /exported patch is empty/u],
  [{ mode: "pr", output: UNVERIFIED }, /every check must pass/u],
  [{ env: { EXCLUDE_PATHS_JSON: '["src/**"]' } }, /excluded path/u],
  [{ patch: "diff --git broken\n", env: { EXCLUDE_PATHS_JSON: '["x/**"]' } }, /unparsable/u],
  [{ env: { PUSHED: "false", PUSH_RESULT: "failure" } }, /push job failed/u],
  [{ env: { PUSHED: "false" } }, /was not pushed/u],
  [{ env: { MINT_SKIP_STATUS: "skipped-kill-switch" } }, /token was skipped/u],
  [
    { mode: "pr", output: { ...VERIFIED, status: "clean" } },
    /reported clean but exported a change/u,
  ],
  [{ publishError: new Error("HTTP 502") }, /PR creation failed: HTTP 502/u],
];

for (const [run, reason] of REASONS) {
  test(`an unpublished run comments the reason ${reason.source} and what is left`, async () => {
    const { posted, isGreen } = await report(await storeResult(run));
    assert.equal(isGreen, false);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, "https://api.github.com/repos/o/r/issues/7/comments");
    assert.match(posted[0].body, reason);
    assert.match(posted[0].body, /\*\*Left to do:\*\* \S/u);
    assert.match(posted[0].body, /actions\/runs\/5/u);
  });
}

test("a refusal gives its reason, and a run without a result says that it is missing", async () => {
  const { runReportOutcome } = await import("../run-ad-hoc-agent-ops/outcome.mjs");
  const root = makeTemporaryDirectory("ad-hoc-refusal-");
  const results = {
    "verify-trigger": { result: "success", outputs: { proceed: "true" } },
    "resolve-ad-hoc": { result: "success", outputs: { "skip-reason": "cap-reached" } },
  };
  await runReportOutcome({ env: { RESULTS_JSON: JSON.stringify(results), RUNNER_TEMP: root } });
  const refused = await report({ REPORT_DIR: path.join(root, "ad-hoc-refusal") });
  assert.match(refused.posted[0].body, /ended without a pull request[\s\S]*cap-reached/u);
  const silent = await report({});
  assert.match(silent.posted[0].body, /result of the ad-hoc \[run\]\(\S+\) is missing/u);
  assert.deepEqual([refused.isGreen, silent.isGreen], [false, false]);
});

test("a branch that was pushed is linked", async () => {
  const { posted } = await report(await storeResult({ publishError: new Error("HTTP 502") }));
  assert.match(posted[0].body, /https:\/\/github\.com\/o\/r\/compare\/main\.\.\.automation\/x/u);
});

test("only a run for an issue of this repository without a pull request is reported", async () => {
  const own = await report({ OPTIONS_JSON: "{}", ISSUE_ARTIFACT_REF: "#9" });
  assert.match(own.posted[0].url, /issues\/9\/comments$/u);
  const numeric = await report({ OPTIONS_JSON: '{"closes-issue":7}' });
  assert.match(numeric.posted[0].url, /issues\/7\/comments$/u);
  const nothing = { posted: [], isGreen: true };
  assert.deepEqual(await report({ OPTIONS_JSON: "{}", ISSUE_ARTIFACT_REF: "o/other#9" }), nothing);
  assert.deepEqual(await report(await storeResult()), nothing);
  assert.deepEqual(await report(await storeResult({ output: UNVERIFIED })), nothing);
});

test("a run that failed after it opened a pull request names both", async () => {
  const labelError = Object.assign(new Error("no label"), { pr: { number: 3 } });
  const { posted, isGreen } = await report(await storeResult({ publishError: labelError }));
  assert.equal(isGreen, false);
  assert.match(
    posted[0].body,
    /failed after it opened #3\.[\s\S]*no label[\s\S]*Check pull request #3/u,
  );
});

test("a run with nothing to change stays green and says so", async () => {
  const stored = await storeResult({ output: { ...VERIFIED, status: "clean" }, patch: "" });
  const { posted, isGreen } = await report(stored);
  assert.equal(isGreen, true);
  assert.match(posted[0].body, /found nothing to change/u);
});

test("every run that should have opened a pull request is reported, in every repository", async () => {
  const caller = workflow("ad-hoc-agent.yml").jobs["report-outcome"];
  const job = workflow("_report-ad-hoc-outcome.yml").jobs["report-unpublished"];
  const readInputs = (inputs, needs) => ({
    mode: evaluate(caller.with.mode, { inputs }),
    "options-json": evaluate(caller.with["options-json"], { inputs }),
    "issue-artifact-ref": evaluate(caller.with["issue-artifact-ref"], { inputs }),
    "results-json": evaluate(caller.with["results-json"], { needs }),
  });
  const isReported = (mode, isPlanned = "false") =>
    evaluate(job.if, {
      inputs: readInputs({ mode }),
      needs: { "report-ad-hoc-outcome": { outputs: { "is-planned-refusal": isPlanned } } },
    });
  assert.equal(isReported("draft-pr", "true"), false);
  assert.deepEqual(["draft-pr", "pr", "verify", "readonly"].map(isReported), [
    true,
    true,
    false,
    false,
  ]);
  const findReport = (stored, refusal) =>
    evaluate(job.steps[0].with["report-artifact"], {
      inputs: { "stored-report": stored },
      needs: { "report-ad-hoc-outcome": { outputs: { "report-artifact": refusal } } },
    });
  const firstAttempt = "automation-ad-hoc-report-custom-draft-pr-5-1";
  assert.deepEqual(
    [findReport(firstAttempt, ""), findReport("", "refusal"), findReport("", "")],
    [firstAttempt, "refusal", ""],
  );
  const requested = { "options-json": '{"closes-issue":"7"}', "issue-artifact-ref": "#9" };
  const needs = { "resolve-ad-hoc": { outputs: { "base-branch": "next" } } };
  const inputs = readInputs(requested, needs);
  const env = Object.fromEntries(
    Object.entries(job.steps[0].env).map(([name, value]) => [name, evaluate(value, { inputs })]),
  );
  const stored = await storeResult({ publishError: new Error("HTTP 502") });
  const { posted } = await report({ ...stored, ...env });
  assert.match(posted[0].url, /issues\/7\/comments$/u);
  assert.match(posted[0].body, /compare\/next\.\.\.automation\/x/u);
});
