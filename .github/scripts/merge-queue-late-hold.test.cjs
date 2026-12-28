"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOW = path.join(__dirname, "..", "workflows", "run-checks.yml");
const CONTRACT_ACTION = "/pr-require-checks/check-pr-contract";
const LATE_HOLD_JOB = "check-late-hold";
const MERGE_QUEUE_EVENT = "merge_group";
const GH_API = path.join(__dirname, "..", "actions", "pr-require-checks", "gh-api.sh");
const DEFAULT_WAIT_SECONDS = Number(
  /RATE_LIMIT_WAIT_SECONDS:-(\d+)/u.exec(fs.readFileSync(GH_API, "utf8"))[1],
);

const { on, jobs } = parseWorkflow(fs.readFileSync(WORKFLOW, "utf8"));
const lateHold = jobs[LATE_HOLD_JOB];

test("a merge-queue run reads the hold label again after every check job", () => {
  const checkJobs = Object.keys(jobs).filter((name) => name !== LATE_HOLD_JOB);
  assert.deepEqual(new Set(lateHold.needs), new Set(checkJobs));
  const runsOn = (event) => evaluate(lateHold.if, { github: { event_name: event } });
  assert.equal(runsOn(MERGE_QUEUE_EVENT), true);
  assert.equal(runsOn("pull_request"), false);
  assert.equal(lateHold.permissions["pull-requests"], "read");
  assert.equal(lateHold.steps.length, 1);
  assert.ok(lateHold.steps[0].uses.endsWith(CONTRACT_ACTION));
});

test("the late read looks only at holds, waits out a rate limit, and cannot outlast its job", () => {
  const options = JSON.parse(lateHold.steps[0].with["options-json"]);
  assert.equal(options["on-unreadable"], "warn");
  assert.equal(options["title-mode"], "off");
  assert.ok(options["rate-limit-wait-seconds"] >= DEFAULT_WAIT_SECONDS);
  assert.ok(options["rate-limit-wait-seconds"] < lateHold["timeout-minutes"] * 60);
});

for (const [layout, results] of [
  ["split", { split: "success", single: "skipped" }],
  ["single", { split: "skipped", single: "success" }],
]) {
  test(`a late hold fails the outcome in ${layout} mode`, () => {
    const job = (result) => ({
      result,
      outputs: { outcome: result === "success" ? "success" : "" },
    });
    const outcomeWhenLateHold = (result) =>
      evaluate(on.workflow_call.outputs.outcome.value, {
        jobs: {
          "run-checks": job(results.split),
          "run-repo-code-checks": job(results.split),
          "run-checks-single": job(results.single),
          [LATE_HOLD_JOB]: { result },
        },
      });
    assert.equal(outcomeWhenLateHold("failure"), "failure");
    assert.equal(outcomeWhenLateHold("cancelled"), "failure");
    assert.equal(outcomeWhenLateHold("success"), "success");
    assert.equal(outcomeWhenLateHold("skipped"), "success");
  });
}
