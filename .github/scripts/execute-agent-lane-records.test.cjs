"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const steps = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "..", "workflows", "_execute-agent.yml"),
    "utf8",
  ),
).jobs["run-agent"].steps;
const stepNamed = (name) => steps.find((s) => s.name === name);
const expr = (text) => `\${{ ${text} }}`;

test("_execute-agent.yml writes one lane-outcome record per leg: the outcome step writes it and the telemetry step opts out", () => {
  const report = steps.find(
    (s) => s.uses === "$/.github/actions/report-lane-outcome",
  );
  const telemetry = steps.find(
    (s) => s.uses === "$/.github/actions/publish-stage-telemetry",
  );
  assert.equal(report.with["lane-id"], expr("inputs.stage"));
  assert.equal(telemetry.with["lane-record"], "false");
});

test("_execute-agent.yml hands the outcome step a Claude leg's stream-json transcript as its messages, apart from the upload step's key and clean gates", () => {
  const report = steps.find(
    (s) => s.uses === "$/.github/actions/report-lane-outcome",
  );
  assert.equal(
    report.with["messages-file"],
    expr(
      "steps.adapter.outputs.result-json != '' && (steps.prepare.outputs.harness || inputs.harness || 'claude-code') == 'claude-code' && fromJSON(steps.adapter.outputs.result-json).transcriptPath || ''",
    ),
  );
  assert.equal(
    report.with["execution-file"],
    expr("steps.normalize.outputs.execution-file"),
  );
  assert.equal(report.if, expr("!cancelled()"));
});

test("_execute-agent.yml uploads each Claude leg's stream-json transcript sealed, after a failed leg too, only with the caller's key and a clean execution file", () => {
  const upload = stepNamed("Upload sealed transcript");
  assert.ok(upload, "the upload step exists");
  assert.equal(upload.uses, "$/.github/actions/upload-lane-transcript");
  assert.equal(upload["continue-on-error"], true);
  for (const condition of [
    "always()",
    "vars.LANE_TRANSCRIPT_PUBLIC_KEY != ''",
    "steps.normalize.outputs.execution-file-clean == 'true'",
    "steps.adapter.outputs.result-json != ''",
    "(steps.prepare.outputs.harness || inputs.harness || 'claude-code') == 'claude-code'",
  ]) {
    assert.ok(upload.if.includes(condition), condition);
  }
  assert.deepEqual(upload.with, {
    "execution-file": expr(
      "fromJSON(steps.adapter.outputs.result-json).transcriptPath",
    ),
    "transcript-format": "jsonl",
    "public-key": expr("vars.LANE_TRANSCRIPT_PUBLIC_KEY"),
    "job-id": `${expr("inputs.stage")}-${expr("inputs.leg-id")}`,
  });
  const order = steps.map((s) => s.id ?? s.name);
  assert.ok(
    order.indexOf("normalize") < order.indexOf("Upload sealed transcript"),
  );
});

test("_execute-agent.yml names each leg's lane-outcome record with the job-id its sealed transcript is uploaded under", () => {
  const report = steps.find(
    (s) => s.uses === "$/.github/actions/report-lane-outcome",
  );
  const upload = stepNamed("Upload sealed transcript");
  assert.equal(report.with["job-id"], upload.with["job-id"]);
  assert.equal(
    report.with["job-id"],
    `${expr("inputs.stage")}-${expr("inputs.leg-id")}`,
  );
});
