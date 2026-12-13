"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function summaryStep() {
  const doc = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "factory-sweep.yml"),
      "utf8",
    ),
  );
  const step = doc.jobs["report-sweep"].steps.find(
    (s) => s.name === "Stage sweep step summary payload",
  );
  assert.ok(step, "report-sweep must stage a sweep step summary payload");
  return step;
}

async function stageSummary(overrides) {
  const payloadFile = path.join(
    makeTemporaryDirectory("factory-sweep-summary-"),
    "summary.json",
  );
  await runFactoryScriptStep(summaryStep(), {
    core: { setOutput: () => {} },
    env: {
      ENABLED: "true",
      SWEEP_KIND: "simplify",
      MERGES: "15",
      THRESHOLD: "15",
      SIMPLIFY_RAN: "true",
      SWEEP_STATUS: "changes-proposed",
      SWEEP_PR: "42",
      REPLENISH_RAN: "false",
      TARGET_BATCH: "0",
      BUFFERED: "0",
      SELECT_RESULT: "success",
      SIMPLIFY_RESULT: "success",
      SIMPLIFY_OUTCOME: "success",
      PUSH_RESULT: "success",
      PUBLISH_RESULT: "success",
      PROMOTE_RESULT: "skipped",
      SUMMARY_PAYLOAD: payloadFile,
      ...overrides,
    },
  });
  return JSON.parse(fs.readFileSync(payloadFile, "utf8"));
}

test("factory-sweep summary wires each upstream job result into the staged outcome", () => {
  const step = summaryStep();
  assert.equal(step.with?.script, "sweep:stage-summary");
  const expected = {
    SELECT_RESULT: "needs.select-sweep-window.result",
    SIMPLIFY_RESULT: "needs.simplify-batch.result",
    SIMPLIFY_OUTCOME: "needs.simplify-batch.outputs.outcome",
    PUSH_RESULT: "needs.push-sweep.result",
    PUBLISH_RESULT: "needs.publish-sweep.result",
    PROMOTE_RESULT: "needs.promote-conwip.result",
  };
  for (const [key, expression] of Object.entries(expected)) {
    assert.equal(step.env[key], `\${{ ${expression} }}`, `${key} wiring`);
  }
});

test("factory-sweep summary reports pass only when every sweep job succeeded or was skipped", async () => {
  assert.equal((await stageSummary({})).status, "pass");
  assert.equal(
    (
      await stageSummary({
        SIMPLIFY_RAN: "false",
        SIMPLIFY_RESULT: "skipped",
        SIMPLIFY_OUTCOME: "",
        PUSH_RESULT: "skipped",
        PUBLISH_RESULT: "skipped",
        SWEEP_STATUS: "",
        SWEEP_PR: "",
      })
    ).status,
    "pass",
  );
});

test("factory-sweep summary fails closed when simplify, push or publish failed", async () => {
  const failing = {
    "simplify job failed": {
      SIMPLIFY_RESULT: "failure",
      SIMPLIFY_OUTCOME: "failure",
      PUSH_RESULT: "skipped",
      PUBLISH_RESULT: "skipped",
    },
    "simplify leg reported failure inside a green job": {
      SIMPLIFY_OUTCOME: "failure",
    },
    "push job failed": { PUSH_RESULT: "failure", PUBLISH_RESULT: "skipped" },
    "publish job failed": { PUBLISH_RESULT: "failure" },
    "publish job cancelled": { PUBLISH_RESULT: "cancelled" },
    "replenishment job failed": { PROMOTE_RESULT: "failure" },
    "window selection failed": { SELECT_RESULT: "failure", ENABLED: "false" },
    "a job result is missing": { PUSH_RESULT: "" },
  };
  for (const [label, overrides] of Object.entries(failing)) {
    assert.equal(
      (await stageSummary(overrides)).status,
      "fail",
      `${label} must stage a fail outcome`,
    );
  }
});

test("factory-sweep summary reports skip when the stage is disabled and nothing failed", async () => {
  const payload = await stageSummary({
    ENABLED: "false",
    SIMPLIFY_RAN: "false",
    SIMPLIFY_RESULT: "skipped",
    SIMPLIFY_OUTCOME: "",
    PUSH_RESULT: "skipped",
    PUBLISH_RESULT: "skipped",
  });
  assert.equal(payload.status, "skip");
  assert.equal(payload.stageId, "factory-sweep (simplify)");
});
