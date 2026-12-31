"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("../../scripts/actions-expression.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const loadWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../../workflows", name), "utf8"));

test("merge-pull-request.yml preflight skips cleanly with a notice when broker-url or broker-audience is empty", () => {
  const doc = loadWorkflow("merge-pull-request.yml");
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
  assert.equal(brokerStep?.uses, "$/.github/actions/report-missing-merge-broker");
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
      [path.join(__dirname, "../report-missing-merge-broker/report.sh")],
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
    assert.match(fs.readFileSync(summary, "utf8"), new RegExp(expectedReason, "u"));
  }
});

test("review-pull-request.yml runs the merge job after a review by hand, and after others only where the review status is required", () => {
  const doc = loadWorkflow("review-pull-request.yml");
  const mergeJobRuns = (eventName, outputs = {}, required = "") =>
    evaluate(doc.jobs["merge-pull-request"].if, {
      github: { event_name: eventName },
      needs: {
        "resolve-pr-context": { outputs: { stage: "all", "run-auto-merge": "true", ...outputs } },
        "publish-pipeline-verdict": {
          result: "success",
          outputs: {
            "pipeline-outcome": "pass",
            "mint-skip-status": "",
            "review-status-required": required,
          },
        },
      },
    });

  assert.equal(mergeJobRuns("workflow_run", {}, "true"), true);
  assert.equal(mergeJobRuns("workflow_run", { "run-auto-merge": "false" }, "true"), false);
  for (const eventName of ["pull_request", "pull_request_target", "workflow_run", "schedule"]) {
    assert.equal(mergeJobRuns(eventName), false, eventName);
  }
  assert.equal(mergeJobRuns("workflow_dispatch"), true);
  assert.equal(mergeJobRuns("workflow_dispatch", { "run-auto-merge": "false" }), false);
  assert.equal(mergeJobRuns("workflow_dispatch", { stage: "code-review" }), false);
  const outcomeFor = (outputs) =>
    evaluate(doc.jobs["merge-pull-request"].with["pipeline-outcome"].slice(3, -2), {
      needs: { "publish-pipeline-verdict": { outputs } },
    });
  const asksForApproval = { "pipeline-outcome": "hold", "approval-environment": "merge-approval" };
  assert.equal(outcomeFor(asksForApproval), "pass");
  assert.equal(outcomeFor({ "pipeline-outcome": "hold", "approval-environment": "" }), "hold");
  assert.equal(
    doc.on.workflow_call.outputs["auto-merge-status"].value,
    `\${{ jobs.merge-pull-request.outputs.auto-merge-status || 'skipped' }}`,
  );
});
