"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { run: collect } = require("../collect-harness-problems/collect.cjs");
const { issueTracker } = require("../report-failure-issue/issue-tracker-fixture.cjs");
const { run } = require("./report.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-03-10T12:00:00Z");
const PROBLEM = {
  fingerprint: "0123456789abcdef",
  stage: "code-review",
  category: "context-missing",
  subject: "GUIDE.md",
  summary: "GUIDE.md is listed as an input but does not exist.",
};
const NAME = "harness-problem-0123456789abcdef";
const EXPECTED_ISSUE = fs.readFileSync(path.join(__dirname, "expected-issue.txt"), "utf8");

const REPO_ROOT = path.join(__dirname, "../../..");

function repository({ threshold = 2 } = {}) {
  const tracker = issueTracker();
  const artifacts = [];
  tracker.client.github.rest.actions = {
    listArtifactsForRepo: async ({ name }) => ({
      data: { artifacts: artifacts.filter((artifact) => artifact.name === name) },
    }),
  };
  const upload = (runId, daysAgo, { fork = false, expired = false } = {}) =>
    artifacts.push({
      name: NAME,
      expired,
      created_at: new Date(NOW - daysAgo * DAY_MS).toISOString(),
      workflow_run: { id: runId, repository_id: 1, head_repository_id: fork ? 2 : 1 },
    });
  const report = async (runId, { daysAgo = 0, problem = PROBLEM } = {}) => {
    upload(runId, daysAgo);
    await run({
      ...tracker.client,
      context: { ...tracker.client.context, runId },
      now: NOW - daysAgo * DAY_MS,
      env: {
        STANDARDS_DIR: process.env.STANDARDS_DIR,
        COMMAND: "report",
        PROBLEM: JSON.stringify(problem),
        SETTINGS: JSON.stringify({ enabled: true, threshold, windowDays: 7 }),
      },
    });
  };
  return { ...tracker, artifacts, upload, report };
}

async function runAgent({ client, artifacts }, runId, stage, harnessProblems) {
  const { executeCommandAsync } = await import("../run-automation-core/cli.ts");
  const config = await executeCommandAsync({
    command: "resolve-config",
    workspaceDir: REPO_ROOT,
    configPath: "automation.json",
    stage: "telemetry-analysis",
  });
  const dir = makeTemporaryDirectory("harness-problem-run-");
  const { outputs } = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: dir,
    stage,
    payload: { harness_problems: harnessProblems },
  });
  const reportsDir = path.join(dir, "reports");
  fs.mkdirSync(reportsDir);
  fs.writeFileSync(path.join(reportsDir, `${stage}.json`), outputs["harness-problem-reports"]);
  const collected = {};
  const coreFor = (target) => ({
    ...client.core,
    setOutput: (name, value) => Object.assign(target, { [name]: value }),
  });
  collect({ core: coreFor(collected), env: { REPORTS_DIR: reportsDir } });
  for (const problem of JSON.parse(collected.problems)) {
    const env = {
      PROBLEM: JSON.stringify(problem),
      RUNNER_TEMP: dir,
      STANDARDS_DIR: process.env.STANDARDS_DIR,
    };
    const marker = {};
    await run({ core: coreFor(marker), env: { ...env, COMMAND: "stage" } });
    artifacts.push({
      name: marker.name,
      expired: false,
      created_at: new Date().toISOString(),
      workflow_run: { id: runId, repository_id: 1, head_repository_id: 1 },
    });
    await run({
      ...client,
      context: { ...client.context, runId },
      env: { ...env, COMMAND: "report", SETTINGS: config.outputs["harness-problem-issues"] },
    });
  }
}

test("with the settings of this repository, two agents open one issue and a third run changes only that issue", async () => {
  const seen = repository();
  await runAgent(seen, 101, "ad-hoc-draft", [
    {
      category: "context-missing",
      subject: "AGENTS.md",
      summary: "The task says to read AGENTS.md first, but the repository has no such file.",
    },
  ]);
  assert.deepEqual(seen.writes, []);
  await runAgent(seen, 102, "code-review", [
    {
      category: "context-missing",
      subject: "./AGENTS.md",
      summary: "AGENTS.md is absent from the checkout.",
    },
  ]);
  const [{ title, body }] = seen.issues;
  const [, fingerprint] = /harness-problem-([0-9a-f]{16}) -->$/u.exec(body);
  assert.equal(`# ${title}\n\n${body}\n`.replace(fingerprint, "<fingerprint>"), EXPECTED_ISSUE);

  const ofPerson = { number: 2, title, body, user: { type: "User", login: "someone" } };
  const ofOtherProblem = { number: 3, title: "Other", body: "- x", user: seen.issues[0].user };
  seen.issues.unshift(ofPerson, ofOtherProblem);
  const untouched = structuredClone([ofPerson, ofOtherProblem]);
  await runAgent(seen, 103, "exploration", [
    { category: "environment", subject: "AGENTS.md", summary: "No AGENTS.md." },
  ]);
  assert.deepEqual(seen.writes, [
    ["create", title],
    ["updated", 1],
  ]);
  assert.deepEqual([ofPerson, ofOtherProblem], untouched);
  const run = (id) => `- https://github.com/o/r/actions/runs/${id}`;
  assert.equal(seen.issues[2].body, body.replace(run(102), `${run(102)}\n${run(103)}`));
});

test("the second run opens the issue, and a repeated run changes nothing", async () => {
  const { issues, writes, report } = repository();
  await report(1, { daysAgo: 2 });
  await report(1, { daysAgo: 2 });
  assert.deepEqual(writes, []);
  await report(2, { daysAgo: 1 });
  await report(2, { daysAgo: 1 });
  assert.deepEqual(writes, [["create", "Fix the environment problem with `GUIDE.md`"]]);
  const [{ body }] = issues;
  assert.match(
    body,
    /^## Summary\n\nNo agent run has the problem with `GUIDE\.md` any more\.\n\n## Motivation\n/u,
  );
  for (const text of ["`code-review`", "`GUIDE.md`", PROBLEM.summary, "/runs/1\n", "/runs/2"]) {
    assert.ok(body.includes(text), text);
  }
});

test("a later run keeps what a person added to the issue, and lists only the runs of the window", async () => {
  const { issues, report } = repository();
  await report(1, { daysAgo: 8 });
  await report(2, { daysAgo: 6 });
  const note = "- https://github.com/o/r/actions/runs/1 fails for another reason";
  issues[0].body = `${issues[0].body}\n\n${note}\nCause: #7`.replaceAll("\n", "\r\n");
  await report(3);
  const { body } = issues[0];
  assert.match(body, /\n- \S+\/runs\/2\n- \S+\/runs\/3\n\n/u);
  assert.doesNotMatch(body, /\/runs\/1\n/u);
  assert.ok(body.endsWith(`${note}\nCause: #7`));
});

test("a run after the window still updates the open issue", async () => {
  const { issues, writes, report } = repository();
  await report(1, { daysAgo: 12 });
  await report(2, { daysAgo: 11 });
  await report(3);
  assert.equal(writes.length, 2);
  assert.match(issues[0].body, /\n\n- \S+\/runs\/3\n\n/u);
});

test("a later run leaves an issue without a list of runs as it is", async () => {
  const { issues, writes, report } = repository();
  await report(1);
  await report(2);
  issues[0].body = `<!-- report-failure-issue: ${NAME} -->`;
  await report(3);
  assert.equal(writes.length, 1);
});

test("a report outside the window, an expired one and one from a fork do not count", async () => {
  const { writes, upload, report } = repository();
  upload(1, 7.1);
  upload(2, 1, { expired: true });
  upload(3, 1, { fork: true });
  await report(4);
  assert.deepEqual(writes, []);
});

test("after the issue is closed, only newer reports open another one", async () => {
  const { issues, writes, report } = repository();
  await report(1, { daysAgo: 5 });
  await report(2, { daysAgo: 4 });
  Object.assign(issues[0], {
    state: "closed",
    closed_at: new Date(NOW - 3 * DAY_MS).toISOString(),
  });
  await report(3, { daysAgo: 2 });
  assert.equal(writes.length, 1);
  await report(4, { daysAgo: 1 });
  assert.equal(writes.length, 2);
});

test("reports from before the close do not count, whichever bot opened the issue", async () => {
  const { issues, writes, report } = repository();
  await report(1, { daysAgo: 5 });
  await report(2, { daysAgo: 4 });
  Object.assign(issues[0], {
    user: { type: "Bot", login: "lanes-app[bot]" },
    state: "closed",
    closed_at: new Date(NOW - 3 * DAY_MS).toISOString(),
  });
  await report(3, { daysAgo: 2 });
  assert.equal(writes.length, 1);
});

test("agent text can neither leave its code span nor add a marker", async () => {
  const { issues, report } = repository({ threshold: 1 });
  const summary = "`@someone <!-- report-failure-issue: other -->`\n## Heading";
  await report(1, { problem: { ...PROBLEM, subject: "@someone", summary } });
  const [{ title, body }] = issues;
  assert.equal(title, "Fix the environment problem with `@someone`");
  assert.ok(body.includes("`'@someone <! -- report-failure-issue: other -- >' ## Heading`\n"));
});
