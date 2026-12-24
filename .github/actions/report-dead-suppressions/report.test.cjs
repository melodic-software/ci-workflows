"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { run } = require("./report.cjs");

const context = {
  repo: { owner: "o", repo: "r" },
  serverUrl: "https://github.com",
  runId: 42,
};
const RUN = "https://github.com/o/r/actions/runs/42";

test("the issue is opened, updated and closed in words that fit a passing run", async () => {
  const issues = [];
  const comments = [];
  const github = {
    hook: { after() {}, error() {} },
    paginate: async () => issues,
    rest: {
      issues: {
        create: async (args) => {
          issues.push({ number: 1, ...args });
          return { data: { number: 1 } };
        },
        createComment: async ({ body }) => comments.push(body),
        update: async ({ state }) => {
          issues[0].state = state;
        },
      },
    },
  };
  const core = { setOutput() {}, warning() {} };
  const report = (found, body) =>
    run({ github, context, core, env: { FOUND: String(found), BODY: body } });

  await report(true, "## Summary\n\nOne.");
  assert.equal(issues[0].title, "Remove lint suppressions that hide no finding");
  assert.ok(issues[0].body.startsWith("## Summary\n\nOne."));
  assert.ok(issues[0].body.includes(`\n\nReported by run: ${RUN}\n\n`));

  await report(true, "Two.");
  await report(false, "");
  assert.deepEqual(comments, [
    `Two.\n\nReported by run: ${RUN}`,
    `No such suppression and no unused \`dead-suppressions-exclude\` entry any more: ${RUN}`,
  ]);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].state, "closed");
});
