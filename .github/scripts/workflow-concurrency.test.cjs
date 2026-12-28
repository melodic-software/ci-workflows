"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(__dirname, "..", "workflows");

const readWorkflow = (name) =>
  parseWorkflow(fs.readFileSync(path.join(WORKFLOWS_DIR, name), "utf8"));

const concurrencyGroup = ({ concurrency }) => concurrency?.group ?? concurrency;

test("no reusable workflow groups its runs by its own file name, which deadlocks a caller that does the same", () => {
  const reusable = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((file) => file.endsWith(".yml"))
    .map((file) => ({ stem: path.parse(file).name, workflow: readWorkflow(file) }))
    .filter(({ workflow }) => Object.hasOwn(Object(workflow.on), "workflow_call"));
  assert.notEqual(reusable.length, 0);
  assert.deepEqual(
    reusable
      .filter(({ stem, workflow }) => `${concurrencyGroup(workflow)}-`.startsWith(`${stem}-`))
      .map(({ stem }) => stem),
    [],
  );
});

test("_partitioned-agent-stage plans fallbacks on LIGHT without id-token: write", () => {
  const stageDoc = readWorkflow("_partitioned-agent-stage.yml");
  const jobId = "select-fallback-partitions";
  const job = stageDoc.jobs[jobId];
  assert.ok(job, `_partitioned-agent-stage.yml missing job ${jobId}`);
  assert.equal(
    job["runs-on"],
    `\${{ vars.RUNNER_ROLE_LIGHT || 'ubuntu-slim' }}`,
    `${jobId} is a short planning job`,
  );
  assert.equal(
    job.permissions?.["id-token"],
    undefined,
    `${jobId} must not request id-token permission`,
  );
});
