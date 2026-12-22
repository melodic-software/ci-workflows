"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("../../scripts/actions-expression.cjs");
const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

test("merge-pull-request.yml preflight skips cleanly with a notice when broker-url or broker-audience is empty", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../workflows/merge-pull-request.yml"),
    "utf8",
  );
  const doc = parseWorkflow(workflow);
  const job = doc.jobs["merge-pull-request"];
  assert.match(
    String(job.outputs?.["auto-merge-status"] ?? ""),
    /steps\.broker\.outputs\.skip-status/u,
  );
  assert.match(
    String(job.outputs?.["auto-merge-reason"] ?? ""),
    /steps\.broker\.outputs\.skip-reason/u,
  );
  const brokerStep = job.steps.find((s) => s.id === "broker");
  assert.ok(brokerStep?.run, "expected broker preflight step");
  assert.equal(
    brokerStep.if,
    `\${{ steps.gate.outputs.enabled == 'true' && (steps.opts.outputs.broker-url == '' || steps.opts.outputs.broker-audience == '') }}`,
  );
  const mintStep = job.steps.find((s) => s.id === "mint");
  assert.equal(
    mintStep.if,
    `\${{ steps.gate.outputs.enabled == 'true' && steps.broker.outputs.skip-status == '' }}`,
  );
  const reconcileStep = job.steps.find((s) => s.id === "reconcile");
  assert.equal(
    reconcileStep.if,
    `\${{ steps.gate.outputs.enabled == 'true' && steps.broker.outputs.skip-status == '' && steps.mint.outputs.skip-status != 'skipped-kill-switch' }}`,
  );

  for (const [brokerUrl, brokerAudience, expectedReason] of [
    ["", "https://broker.example", "missing-broker-url"],
    ["", "", "missing-broker-url"],
    ["https://broker.example", "", "missing-broker-audience"],
  ]) {
    const dir = makeTemporaryDirectory("merge-broker-preflight-");
    const output = path.join(dir, "output");
    const summary = path.join(dir, "summary");
    fs.writeFileSync(output, "");
    fs.writeFileSync(summary, "");
    const stdout = execFileSync(
      "bash",
      ["-e", "-u", "-o", "pipefail", "-c", brokerStep.run],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          PR_NUMBER: "42",
          BROKER_URL: brokerUrl,
          BROKER_AUDIENCE: brokerAudience,
        },
      },
    );
    assert.match(stdout, /::notice::/u);
    const outText = fs.readFileSync(output, "utf8");
    assert.match(outText, /^skip-status=skipped$/mu);
    assert.match(outText, new RegExp(`^skip-reason=${expectedReason}$`, "mu"));
    assert.match(
      fs.readFileSync(summary, "utf8"),
      new RegExp(expectedReason, "u"),
    );
  }
});

test("review-pull-request.yml skips the merge job only on pull_request, where the lanes token broker refuses a merge token", () => {
  const doc = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../../workflows/review-pull-request.yml"),
      "utf8",
    ),
  );
  const mergeJobRuns = (eventName, outputs = {}) =>
    evaluate(doc.jobs["merge-pull-request"].if, {
      github: { event_name: eventName },
      needs: {
        "resolve-pr-context": {
          outputs: { stage: "all", "run-auto-merge": "true", ...outputs },
        },
      },
    });

  assert.equal(mergeJobRuns("pull_request"), false);
  for (const eventName of [
    "workflow_run",
    "pull_request_target",
    "workflow_dispatch",
    "schedule",
  ]) {
    assert.equal(mergeJobRuns(eventName), true, eventName);
    assert.equal(
      mergeJobRuns(eventName, { "run-auto-merge": "false" }),
      false,
      eventName,
    );
    assert.equal(
      mergeJobRuns(eventName, { stage: "code-review" }),
      false,
      eventName,
    );
  }
  assert.equal(
    doc.on.workflow_call.outputs["auto-merge-status"].value,
    `\${{ jobs.merge-pull-request.outputs.auto-merge-status || 'skipped' }}`,
  );
});
