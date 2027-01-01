"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { REPO_ROOT } = require("./github-module-graph.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(REPO_ROOT, ".github", "workflows");
const CALLED_FILE = /\/\.github\/workflows\/([\w-]+\.yml)@/u;
const SECRET = /^\$\{\{ secrets\.(\w+) \}\}$/u;
const FALLBACK = "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";
const AUTOMATIONS = "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN";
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

function findJobProblems(jobs) {
  return Object.entries(jobs).flatMap(([id, { permissions, secrets }]) => {
    if (secrets === "inherit") return [`${id} inherits every secret`];
    const allowed = [AUTOMATIONS, FALLBACK];
    const foreign = secretNames(secrets).filter((name) => !allowed.includes(name));
    return [
      ...(permissions ? [] : [`${id} states no permissions`]),
      ...foreign.map((name) => `${id} gets ${name}`),
    ];
  });
}

const callerJobs = readWorkflow("on-command-label.yml").jobs;

test("each command label job states its permissions and gets only its own token and the fallback", () => {
  assert.deepEqual(findJobProblems(callerJobs), []);
});

test("a missing permissions block, a foreign token and inherited secrets are found", () => {
  const problemsAfter = (change) => findJobProblems({ job: { ...callerJobs.explore, ...change } });
  const foreign = "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN";
  assert.deepEqual(problemsAfter({}), []);
  assert.deepEqual(problemsAfter({ permissions: undefined }), ["job states no permissions"]);
  assert.deepEqual(problemsAfter({ secrets: "inherit" }), ["job inherits every secret"]);
  assert.deepEqual(problemsAfter({ secrets: { TOKEN: `\${{ secrets.${foreign} }}` } }), [
    `job gets ${foreign}`,
  ]);
});

test("each command label job gets exactly the permissions that its called workflow uses", () => {
  for (const [id, { permissions, uses }] of Object.entries(callerJobs)) {
    const { jobs } = readWorkflow(CALLED_FILE.exec(uses)[1]);
    assert.deepEqual(permissions, highestPermissions(Object.values(jobs)), id);
  }
});

test("the triage agent reads untrusted issue text and may only read contents", () => {
  const { jobs } = readWorkflow("triage-work-item.yml");
  assert.deepEqual(jobs["triage-work-item"].permissions, { contents: "read" });
  assert.deepEqual(highestPermissions(Object.values(jobs)), {
    contents: "read",
    "id-token": "write",
    issues: "write",
  });
});
