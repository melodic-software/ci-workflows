"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { REPO_ROOT } = require("./github-module-graph.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(REPO_ROOT, ".github", "workflows");
const LANE_FILE = /^\$\/\.github\/workflows\/(_lane-[\w-]+\.yml)$/u;
const SECRET = /^\$\{\{ secrets\.(\w+) \}\}$/u;
const FALLBACK = "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";
const LEVELS = ["none", "read", "write"];

const readWorkflow = (name) => parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, name), "utf8"));
const secretsOf = (job) =>
  Object.values(job.secrets ?? {}).map((value) => {
    assert.match(value, SECRET);
    return SECRET.exec(value)[1];
  });

function highestPermissions(jobs) {
  const highest = {};
  for (const { permissions } of jobs) {
    for (const [scope, level] of Object.entries(permissions)) {
      if (LEVELS.indexOf(level) > LEVELS.indexOf(highest[scope])) highest[scope] = level;
    }
  }
  return highest;
}

const lanes = Object.entries(readWorkflow("run-automation-lanes.yml").jobs).flatMap(([id, job]) => {
  const file = LANE_FILE.exec(job.uses)?.[1];
  return file ? [{ id, job, file, laneJobs: Object.values(readWorkflow(file).jobs) }] : [];
});

test("every lane file is started by the router", () => {
  const files = fs.readdirSync(WORKFLOWS).filter((name) => name.startsWith("_lane-"));
  assert.deepEqual(lanes.map(({ file }) => file).sort(), files.sort());
});

test("a lane gets exactly the permissions and secrets that its own jobs use", () => {
  for (const { id, job, laneJobs } of lanes) {
    assert.deepEqual(job.permissions, highestPermissions(laneJobs), id);
    assert.deepEqual(new Set(secretsOf(job)), new Set(laneJobs.flatMap(secretsOf)), id);
  }
});

test("a job of a lane gets the token of one role and the fallback", () => {
  for (const { id, laneJobs } of lanes) {
    for (const job of laneJobs) {
      const roles = secretsOf(job).filter((secret) => secret !== FALLBACK);
      assert.ok(roles.length <= 1, `${id} ${job.name}: ${roles.join(", ")}`);
    }
  }
});

test("the triage job reads issue text and gets only the token of the issue lane", () => {
  const { jobs } = readWorkflow("_lane-issue-triage.yml");
  assert.deepEqual(secretsOf(jobs["triage-work-item"]), [
    "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN",
    FALLBACK,
  ]);
});
