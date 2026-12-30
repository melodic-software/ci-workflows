"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { issueTracker } = require("../report-failure-issue/issue-tracker-fixture.cjs");
const { run } = require("./report.cjs");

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
        COMMAND: "report",
        PROBLEM: JSON.stringify(problem),
        SETTINGS: JSON.stringify({ enabled: true, threshold, windowDays: 7 }),
      },
    });
  };
  return { ...tracker, upload, report };
}

test("the second run opens the issue, and the runs around it change nothing", async () => {
  const { issues, writes, report } = repository();
  await report(1, { daysAgo: 2 });
  await report(1, { daysAgo: 2 });
  assert.deepEqual(writes, []);
  await report(2, { daysAgo: 1 });
  await report(3);
  assert.deepEqual(writes, [["create", "Fix the harness problem with GUIDE.md"]]);
  const [{ body }] = issues;
  for (const text of ["`code-review`", "`GUIDE.md`", PROBLEM.summary, "/runs/1\n", "/runs/2"]) {
    assert.ok(body.includes(text), text);
  }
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

test("agent text can neither leave its code span nor add a marker", async () => {
  const { issues, report } = repository({ threshold: 1 });
  const summary = "`@someone <!-- report-failure-issue: other -->`\n## Heading";
  await report(1, { problem: { ...PROBLEM, summary } });
  const [{ body }] = issues;
  assert.ok(body.includes("`'@someone <! -- report-failure-issue: other -- >' ## Heading`\n"));
});

test("collect lists a fingerprint of several stages once and ignores a malformed one", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-problem-reports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const other = { ...PROBLEM, fingerprint: "fedcba9876543210" };
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify([PROBLEM]));
  fs.writeFileSync(
    path.join(dir, "b.json"),
    JSON.stringify([{ ...PROBLEM, stage: "security-review" }, other, { fingerprint: "../x" }]),
  );
  const outputs = {};
  const core = { setOutput: (name, value) => Object.assign(outputs, { [name]: value }) };
  await run({ core, env: { COMMAND: "collect", REPORTS_DIR: dir } });
  assert.deepEqual(JSON.parse(outputs.problems), [PROBLEM, other]);
});
