"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { APP_SLUG, CI_RULE, HEAD, QUEUE_RULE, pull, run } = require("./fleet-fixtures.cjs");

const rules = [CI_RULE, QUEUE_RULE];
const armed = pull(7, { auto_merge: { enabled_by: { login: `${APP_SLUG}[bot]` } } });
const queued = ["enqueuePullRequest", "PR_7", HEAD];

test("the App enqueues its own armed update without disarming it", async () => {
  const { counts, mutations } = await run({ rules, pulls: [armed] });
  assert.deepEqual(mutations, [queued]);
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
});

test("the App leaves its armed update in the merge queue", async () => {
  const { counts, mutations } = await run({
    rules,
    pulls: [armed],
    states: [{ isInMergeQueue: true }],
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 0, skipped: 1, failed: 0 });
});

test("an already-mergeable pull request is enqueued directly", async () => {
  const { counts, mutations } = await run({
    rules,
    errors: { enqueuePullRequest: [new Error("Pull request is in clean status")] },
  });
  assert.deepEqual(mutations, [queued]);
  assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 0 });
});

for (const [slug, name] of [
  ["my-org-release-bot", "my-org-release-bot"],
  ["", "merge app"],
]) {
  test(`a workflows permission refusal names ${name} and the next update still queues`, async () => {
    const { counts, log, mutations } = await run({
      rules,
      pulls: [pull(7), pull(8)],
      env: { OPTIONS_JSON: JSON.stringify({ "app-slug": slug, "dry-run": false }) },
      errors: { enqueuePullRequest: [new Error("refused without `workflows` permission")] },
    });
    assert.deepEqual(mutations, [["enqueuePullRequest", "PR_8", HEAD]]);
    assert.deepEqual(counts, { queued: 1, skipped: 0, failed: 1 });
    assert.ok(log.includes(`warning: ${name} lacks workflows: write, so #7 was not queued`));
    assert.doesNotMatch(log, /melodic-release/u);
    assert.match(log, /^failed: .*1 pull request/mu);
  });
}

test("a head mismatch reports the merge error without a permission warning", async () => {
  const { counts, mutations, log } = await run({
    rules,
    errors: { enqueuePullRequest: new Error("Head sha did not match") },
  });
  assert.deepEqual(mutations, []);
  assert.deepEqual(counts, { queued: 0, skipped: 0, failed: 1 });
  assert.match(log, /^warning: Could not queue #7: Head sha did not match$/mu);
  assert.doesNotMatch(log, /workflows: write/u);
  assert.match(log, /^failed: /mu);
});

test("unreadable commit metadata disarms only an armed update", async () => {
  const { counts, mutations, log } = await run({
    pulls: [armed, pull(8)],
    message: "build: bump x",
  });
  assert.deepEqual(mutations, [["disablePullRequestAutoMerge", "PR_7", undefined]]);
  assert.deepEqual(counts, { queued: 0, skipped: 2, failed: 0 });
  assert.match(log, /#8 left alone: .*no readable Dependabot metadata/u);
});
