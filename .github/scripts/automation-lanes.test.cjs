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
const AUTOMATIONS = "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN";
const TOKEN_OF_WORKFLOW = {
  "$/.github/workflows/triage-work-item.yml": "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN",
};
const LEVELS = ["none", "read", "write"];

const readWorkflow = (name) => parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, name), "utf8"));
const secretNames = (secrets = {}) =>
  Object.values(secrets).map((value) => SECRET.exec(value)?.[1] ?? value);

function highestPermissions(jobs) {
  const highest = {};
  for (const { permissions } of jobs) {
    for (const [scope, level] of Object.entries(permissions ?? {})) {
      if (LEVELS.indexOf(level) > LEVELS.indexOf(highest[scope])) highest[scope] = level;
    }
  }
  return highest;
}

function findLaneJobProblems(jobs) {
  return Object.entries(jobs).flatMap(([id, { permissions, secrets, uses }]) => {
    if (secrets === "inherit") return [`${id} inherits every secret`];
    const allowed = [TOKEN_OF_WORKFLOW[uses] ?? AUTOMATIONS, FALLBACK];
    const foreign = secretNames(secrets).filter((name) => !allowed.includes(name));
    return [
      ...(permissions ? [] : [`${id} states no permissions`]),
      ...foreign.map((name) => `${id} gets ${name}`),
    ];
  });
}

const router = readWorkflow("run-automation-lanes.yml");
const lanes = Object.entries(router.jobs).flatMap(([id, job]) => {
  const file = LANE_FILE.exec(job.uses)?.[1];
  return file ? [{ id, job, file, jobs: readWorkflow(file).jobs }] : [];
});

test("the router starts every lane file", () => {
  const files = fs.readdirSync(WORKFLOWS).filter((name) => name.startsWith("_lane-"));
  assert.deepEqual(lanes.map(({ file }) => file).sort(), files.sort());
});

test("each job of a lane states its permissions and gets only its own token and the fallback", () => {
  for (const { file, jobs } of lanes) {
    assert.deepEqual(findLaneJobProblems(jobs), [], file);
  }
});

test("a missing permissions block, a foreign token and inherited secrets are found", () => {
  const { jobs } = readWorkflow("_lane-issue-triage.yml");
  const problemsAfter = (change) =>
    findLaneJobProblems({ job: { ...jobs["triage-work-item"], ...change } });
  assert.deepEqual(problemsAfter({}), []);
  assert.deepEqual(problemsAfter({ permissions: undefined }), ["job states no permissions"]);
  assert.deepEqual(problemsAfter({ secrets: "inherit" }), ["job inherits every secret"]);
  assert.deepEqual(problemsAfter({ secrets: { TOKEN: `\${{ secrets.${AUTOMATIONS} }}` } }), [
    `job gets ${AUTOMATIONS}`,
  ]);
});

test("the router gives a lane exactly the permissions and secrets that its jobs use", () => {
  for (const { id, job, jobs } of lanes) {
    const laneJobs = Object.values(jobs);
    assert.deepEqual(job.permissions, highestPermissions(laneJobs), id);
    assert.deepEqual(
      new Set(secretNames(job.secrets)),
      new Set(laneJobs.flatMap(({ secrets }) => secretNames(secrets))),
      id,
    );
  }
  const { permissions, secrets } = router.jobs["run-work-admission-after-triage"];
  assert.deepEqual(permissions, { contents: "read", "id-token": "write", issues: "write" });
  assert.equal(secrets, undefined);
});

test("work admission follows triage only when the trigger was accepted", () => {
  const { needs, if: condition } = router.jobs["run-work-admission-after-triage"];
  assert.deepEqual(needs, ["run-issue-triage"]);
  assert.match(condition, /&& needs\.run-issue-triage\.outputs\.proceed == 'true'/u);
  assert.equal(
    readWorkflow("_lane-issue-triage.yml").on.workflow_call.outputs.proceed.value,
    `\${{ jobs.verify-trigger.outputs.proceed }}`,
  );
});

test("the triage job reads untrusted issue text and may only read contents and write issues", () => {
  const triage = readWorkflow("_lane-issue-triage.yml").jobs["triage-work-item"];
  assert.deepEqual(triage.permissions, {
    contents: "read",
    "id-token": "write",
    issues: "write",
  });
});
