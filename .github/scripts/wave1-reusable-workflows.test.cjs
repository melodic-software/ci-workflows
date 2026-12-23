"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

const WAVE1_REUSABLES = [
  {
    file: "pr-check-contract-reusable.yml",
    jobId: "pr-check-contract",
    uses: "$/.github/actions/pr-require-checks/check-pr-contract",
    outputs: ["contract", "draft"],
  },
  {
    file: "pr-review-resolve-trigger.yml",
    jobId: "resolve-review-trigger",
    uses: "$/.github/actions/resolve-pr-review-trigger",
    outputs: ["proceed", "reason", "pr-number", "head-sha"],
  },
  {
    file: "pr-require-checks-report-status.yml",
    jobId: "report-ci-status",
    uses: "$/.github/actions/pr-require-checks/report-ci-status",
    outputs: ["draft"],
  },
];

test("Wave 1 reusable workflows enforce <= 7 inputs, $/ action refs, zero comments, and empty actions.lock entries", () => {
  const lockText = fs.readFileSync(
    path.join(REPO_ROOT, ".github/workflows/actions.lock"),
    "utf8",
  );
  for (const spec of WAVE1_REUSABLES) {
    const raw = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows", spec.file),
      "utf8",
    );
    assert.doesNotMatch(raw, /^\s*#/mu, `${spec.file} must have zero comments`);
    assert.doesNotMatch(
      raw,
      /\bfromJSON\s*\(/iu,
      `${spec.file} must not use fromJSON`,
    );
    const wf = parseWorkflow(raw);
    const inputs = Object.keys(wf.on?.workflow_call?.inputs ?? {});
    assert.ok(
      inputs.length <= 7,
      `${spec.file} has ${inputs.length} inputs (max 7)`,
    );
    const outputs = Object.keys(wf.on?.workflow_call?.outputs ?? {});
    for (const outputName of spec.outputs) {
      assert.ok(
        outputs.includes(outputName),
        `${spec.file} must expose output ${outputName}`,
      );
    }
    const job = wf.jobs?.[spec.jobId];
    assert.ok(job, `${spec.file} must define job ${spec.jobId}`);
    assert.equal(job.steps?.length, 1);
    assert.equal(job.steps[0].uses, spec.uses);
    assert.ok(
      lockText.includes(`'.github/workflows/${spec.file}': []`),
      `actions.lock must record empty dependency list for ${spec.file}`,
    );
  }
});
