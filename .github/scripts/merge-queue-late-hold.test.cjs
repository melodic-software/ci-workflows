"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(__dirname, "..", "workflows");
const CONTRACT_ACTION = "/pr-require-checks/check-pr-contract";
const MERGE_QUEUE_EVENT = "merge_group";

for (const [file, job] of [
  ["_run-checks-single.yml", "run-checks-single"],
  ["run-checks.yml", "run-checks"],
]) {
  test(`${job} ends a merge-queue run by reading the hold label again`, () => {
    const { jobs } = parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, file), "utf8"));
    const last = jobs[job].steps.at(-1);
    assert.ok(last.uses?.endsWith(CONTRACT_ACTION), `last step: ${last.name}`);
    assert.ok(!last["continue-on-error"]);
    const runsOn = (event) => evaluate(last.if, { github: { event_name: event } });
    assert.equal(runsOn(MERGE_QUEUE_EVENT), true);
    assert.equal(runsOn("pull_request"), false);
    assert.equal(jobs[job].permissions["pull-requests"], "read");
    assert.deepEqual(JSON.parse(last.with["options-json"]), { "on-unreadable": "warn" });

    const outcomeWhenLateHold = (outcome) =>
      evaluate(jobs[job].outputs.outcome, {
        steps: {
          core_outcome: { outputs: { outcome: "success" } },
          outcome: { outputs: { outcome: "success" } },
          late_hold: { outcome },
        },
      });
    assert.equal(outcomeWhenLateHold("failure"), "failure");
    assert.equal(outcomeWhenLateHold("success"), "success");
    assert.equal(outcomeWhenLateHold("skipped"), "success");
  });
}
