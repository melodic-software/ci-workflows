"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { RUN_URL, issueTracker } = require("../report-failure-issue/issue-tracker-fixture.cjs");
const { run } = require("./report.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

test("the issue is opened, updated and closed in words that fit a passing run", async () => {
  const { issues, comments, client } = issueTracker();
  const report = (found, body) =>
    run({
      ...client,
      env: { STANDARDS_DIR: process.env.STANDARDS_DIR, FOUND: String(found), BODY: body },
    });

  await report(true, "One.");
  assert.equal(issues[0].title, "Remove lint suppressions that hide no finding");
  assert.match(
    issues[0].body,
    /^## Summary\n\nEvery lint suppression .+\n\n## Motivation\n\nOne without an effect .+\n\n## Context\n\nOne\.\n/u,
  );
  assert.ok(issues[0].body.includes(`\n\nReported by run: ${RUN_URL}\n\n`));

  await report(true, "Two.");
  await report(false, "");
  assert.deepEqual(
    comments.map(({ body }) => body),
    [
      `Two.\n\nReported by run: ${RUN_URL}`,
      `No such suppression and no unused \`dead-suppressions-exclude\` entry any more: ${RUN_URL}`,
    ],
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].state, "closed");
});
