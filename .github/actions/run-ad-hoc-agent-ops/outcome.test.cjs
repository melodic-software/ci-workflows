"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { readAssignments } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const TRUSTED = { result: "success", outputs: { proceed: "true" } };
const SKIPPED = { result: "skipped", outputs: {} };

const prepared = (outputs) => ({ result: "success", outputs });

function reportOutcome({
  trigger = TRUSTED,
  preparation = prepared({ "should-run": "true" }),
  published = SKIPPED.outputs,
  ...env
}) {
  const root = makeTemporaryDirectory("ad-hoc-outcome-");
  const file = (name) => path.join(root, name);
  const run = spawnSync(process.execPath, [path.join(__dirname, "dispatch.mjs")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      AD_HOC_OPERATION: "report-outcome",
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: file("output"),
      GITHUB_STEP_SUMMARY: file("summary"),
      CAPABILITY: "custom",
      MODE: "draft-pr",
      EVENT_NAME: "workflow_dispatch",
      RESULTS_JSON: JSON.stringify({
        "verify-trigger": trigger,
        "resolve-ad-hoc": preparation,
        "publish-ad-hoc-result": { result: "success", outputs: published },
      }),
      ...env,
    },
  });
  return {
    isGreen: run.status === 0,
    annotation: run.stdout.trim(),
    summary: fs.readFileSync(file("summary"), "utf8"),
    outputs: readAssignments(fs.readFileSync(file("output"), "utf8")),
  };
}

const LIMIT = "open-pr-limit-reached (1/1) for custom. Fix: merge one.";
const refused = (reason) => prepared({ "should-run": "false", "skip-reason": reason });

test("a refused run ends red and gives its reason in the summary and in a result file", () => {
  const { isGreen, annotation, summary, outputs } = reportOutcome({ preparation: refused(LIMIT) });
  assert.equal(isGreen, false);
  assert.equal(annotation, `::error title=Ad-hoc run%3A refused::${LIMIT}`);
  assert.ok(
    summary.startsWith(
      `The agent did not start, because the run was refused.\n\n### Open points\n\n- ${LIMIT}\n`,
    ),
    summary,
  );
  assert.equal(outputs.outcome, "refused");
  assert.equal(outputs["refusal-reason"], LIMIT);
  const stored = path.join(outputs["report-dir"], "result.json");
  const result = JSON.parse(fs.readFileSync(stored, "utf8"));
  assert.equal(result.outcome, "refused");
  assert.equal(result.publishBlockedReason, LIMIT);
  assert.deepEqual(result.gaps, { unfinished: [], failed: [], unverified: [] });
  assert.deepEqual([result.hold, result.output, result.harnessProblems], [false, null, []]);
  assert.equal(result.benchmarkGate.required, false);
});

test("every refusal names its cause, and only a planned one of a schedule stays green", () => {
  const untrusted = { result: "success", outputs: { proceed: "false", reason: "untrusted-actor" } };
  for (const [run, cause, isPlanned] of [
    [{ preparation: refused(LIMIT) }, /^open-pr-limit-reached/u, true],
    [{ preparation: prepared({}) }, /^stage-disabled: .*Fix: /u, true],
    [
      { preparation: prepared({ "skip-reason": "provider-disabled: x." }) },
      /^provider-disabled/u,
      true,
    ],
    [{ preparation: refused("broker-not-configured: x.") }, /^broker-not-configured/u, false],
    [
      { trigger: untrusted, preparation: SKIPPED },
      /^trigger-refused: untrusted-actor\. Fix: /u,
      false,
    ],
    [{ preparation: SKIPPED }, /^event-not-supported: .*Fix: /u, false],
    [{ trigger: SKIPPED, preparation: SKIPPED }, /^ci-budget-paused: .*Not a fix: /u, false],
  ]) {
    const byHand = reportOutcome(run);
    assert.deepEqual([byHand.isGreen, byHand.outputs["is-planned-refusal"]], [false, "false"]);
    const { isGreen, annotation, outputs } = reportOutcome({ ...run, EVENT_NAME: "schedule" });
    assert.match(outputs["refusal-reason"], cause);
    assert.equal(isGreen, isPlanned);
    assert.equal(outputs["is-planned-refusal"], String(isPlanned));
    assert.match(annotation, isPlanned ? /^::notice /u : /^::error /u);
  }
});

test("the color and the annotation of a run show its outcome", () => {
  const draft = { "pr-number": "7" };
  for (const [published, isGreen, annotation] of [
    [{ outcome: "changes-proposed", ...draft }, true, /^$/u],
    [{ outcome: "clean" }, true, /^$/u],
    [{ outcome: "findings-reported" }, true, /^$/u],
    [
      { outcome: "changes-unverified", ...draft },
      true,
      /^::warning title=Ad-hoc run%3A changes-unverified::Draft pull request #7 is open, but something is left to check or to do/u,
    ],
    [
      { outcome: "changes-unfinished", ...draft },
      false,
      /^::error .*Draft pull request #7 is open, but the agent stopped before it was done/u,
    ],
    [
      { outcome: "failed", "publish-blocked-reason": "the patch was rejected" },
      false,
      /^::error .*the patch was rejected$/u,
    ],
    [
      { outcome: "skipped", "publish-blocked-reason": "the branch was not pushed" },
      false,
      /^::error .*not pushed$/u,
    ],
    [{}, false, /^::error title=Ad-hoc run%3A failed::The run stored no result/u],
  ]) {
    const run = reportOutcome({ published });
    const outcome = published.outcome ?? "failed";
    assert.equal(run.isGreen, isGreen, outcome);
    assert.match(run.annotation, annotation);
    assert.equal(run.outputs["report-dir"] ?? "", "");
  }
});
