"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflowsDir = path.join(__dirname, "..", "workflows");

const workflowFiles = fs
  .readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml"))
  .sort();

const RUNS_CLAUDE =
  /(?:^|\/)anthropics\/claude-code-action@[^@]+$|(?:^|\/)\.github\/actions\/run-claude-cli(?:@[^@]*)?$/u;
const REPORTS_OUTCOME = /(?:^|\/)\.github\/actions\/report-lane-outcome(?:@[^@]*)?$/u;

const jobSteps = (job) => (job?.steps ?? []).flatMap((step) => step?.parallel ?? [step]);

function laneJobs(workflow) {
  return Object.entries(workflow.jobs ?? {})
    .map(([job, definition]) => [job, jobSteps(definition)])
    .filter(([, steps]) => steps.some((step) => RUNS_CLAUDE.test(String(step?.uses ?? ""))));
}

const parseFile = (file) => parseWorkflow(fs.readFileSync(file, "utf8"));

let parsedWorkflows;
function workflows() {
  parsedWorkflows ??= workflowFiles.map((name) => [name, parseFile(path.join(workflowsDir, name))]);
  return parsedWorkflows;
}

test("the check detects no direct run-claude-cli lanes in active workflows", () => {
  assert.notEqual(workflowFiles.length, 0);
  const lanes = workflows().flatMap(([name, workflow]) =>
    laneJobs(workflow).map(([job]) => `${name}:${job}`),
  );
  assert.deepEqual(lanes.sort(), []);
});

// LANE_STEP in https://github.com/melodic-software/claude-code-plugins/blob/main/scripts/lane-transcripts/pull.mjs
const LANE_STEP = /^(Record|Report) .*\b(leg|outcome)\b/u;

function misnamedReports(workflow) {
  return Object.values(workflow.jobs ?? {})
    .flatMap(jobSteps)
    .filter((step) => REPORTS_OUTCOME.test(String(step?.uses ?? "")))
    .map((step) => step.name ?? "(unnamed)")
    .filter((name) => !LANE_STEP.test(name));
}

test("every report-lane-outcome step has a name the lane-outcome puller reads", () => {
  assert.deepEqual(
    workflows().flatMap(([file, workflow]) =>
      misnamedReports(workflow).map((name) => `${file}: ${name}`),
    ),
    [],
  );
});
