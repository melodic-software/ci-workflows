"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const reconcile = require("./reconcile.cjs");

function createFakeCore() {
  const outputs = {};
  const infos = [];
  const summaries = [];
  let pending = {};
  const summary = {
    addHeading(text, level) {
      pending.heading = { text, level };
      return summary;
    },
    addTable(rows) {
      pending.table = rows;
      return summary;
    },
    async write() {
      summaries.push(pending);
      pending = {};
    },
  };
  return {
    outputs,
    infos,
    summaries,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: (message) => {
        infos.push(message);
      },
      summary,
    },
  };
}

test("fetchState writes normalized payload JSON from GraphQL PR state", async () => {
  const dir = makeTemporaryDirectory("reconcile-fetch-");
  const payloadFile = path.join(dir, "payload.json");
  const calls = [];
  const github = {
    async graphql(query, variables) {
      calls.push({ query, variables });
      return {
        repository: {
          pullRequest: {
            id: "PR_kwDO123",
            state: "OPEN",
            isDraft: false,
            headRefOid: "abc123",
          },
        },
      };
    },
  };
  await reconcile.fetchState({
    github,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    env: {
      PR_NUMBER: "42",
      MERGE_ENABLED: "true",
      PIPELINE_OUTCOME: "pass",
      VERIFY_HOLD: "false",
      HEAD_SHA: "abc123",
      PAYLOAD_FILE: payloadFile,
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].variables, {
    owner: "melodic-software",
    repo: "ci-workflows",
    number: 42,
  });
  assert.match(calls[0].query, /pullRequest\(number:\s*\$number\)/u);
  const written = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.deepEqual(written, {
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: "abc123",
    pullRequest: {
      id: "PR_kwDO123",
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc123",
    },
  });
});

test("arm enables auto-merge and records enabledAt in summary", async () => {
  const { core, outputs, summaries } = createFakeCore();
  const seen = [];
  const github = {
    async graphql(query, variables) {
      seen.push({ query, variables });
      return {
        enablePullRequestAutoMerge: {
          pullRequest: {
            id: "PR_1",
            autoMergeRequest: { enabledAt: "2026-12-09T18:00:00Z" },
          },
        },
      };
    },
  };
  await reconcile.arm({
    github,
    core,
    env: {
      PR_NUMBER: "7",
      HEAD_SHA: "deadbeef",
      MUTATION_INPUT: JSON.stringify({
        pullRequestId: "PR_1",
        expectedHeadOid: "deadbeef",
      }),
    },
  });
  assert.equal(outputs["auto-merge-status"], "armed");
  assert.match(seen[0].query, /enablePullRequestAutoMerge/u);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].heading.text, "Auto-Merge: PR #7");
  assert.deepEqual(summaries[0].table.at(-1), [
    "Detail",
    "2026-12-09T18:00:00Z",
  ]);
});

test("arm downgrades clean/unstable status errors to skipped without throwing", async () => {
  const { core, outputs, infos, summaries } = createFakeCore();
  const github = {
    async graphql() {
      throw new Error("Pull request is in clean status\n|retry");
    },
  };
  await reconcile.arm({
    github,
    core,
    env: {
      PR_NUMBER: "9",
      HEAD_SHA: "cafebabe",
      MUTATION_INPUT: JSON.stringify({
        pullRequestId: "PR_9",
        expectedHeadOid: "cafebabe",
      }),
    },
  });
  assert.equal(outputs["auto-merge-status"], "skipped");
  assert.equal(infos.length, 1);
  assert.match(infos[0], /Pull request is in clean status retry/u);
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].table[1], ["Status", "`skipped`"]);
});

test("arm writes sanitized failure summary and rethrows unexpected GraphQL errors", async () => {
  const { core, outputs, summaries } = createFakeCore();
  const github = {
    async graphql() {
      throw new Error("Resource not accessible\n|by integration");
    },
  };
  await assert.rejects(
    reconcile.arm({
      github,
      core,
      env: {
        PR_NUMBER: "11",
        HEAD_SHA: "01234567",
        MUTATION_INPUT: JSON.stringify({
          pullRequestId: "PR_11",
          expectedHeadOid: "01234567",
        }),
      },
    }),
    /Resource not accessible/u,
  );
  assert.equal(outputs["auto-merge-status"], undefined);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].heading.text, "Auto-Merge Failed: PR #11");
  assert.deepEqual(summaries[0].table[1], [
    "`failed`",
    "Resource not accessible by integration",
  ]);
});

test("enqueue, merge, dequeue, and disarm set expected statuses and summaries", async () => {
  const cases = [
    {
      fn: "enqueue",
      mutation: /enqueuePullRequest/u,
      response: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } },
      expectedStatus: "enqueued",
      heading: "Merge Queue Enqueued: PR #12",
      lastRow: ["Entry", "MQE_1"],
    },
    {
      fn: "merge",
      mutation: /mergePullRequest/u,
      response: {
        mergePullRequest: { pullRequest: { id: "PR_12", merged: true } },
      },
      expectedStatus: "merged",
      heading: "Squash-Merged: PR #12",
      lastRow: ["Head SHA", "`abcd1234`"],
    },
    {
      fn: "dequeue",
      mutation: /dequeuePullRequest/u,
      response: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } },
      expectedStatus: "dequeued",
      heading: "Merge Queue Dequeued: PR #12",
      lastRow: ["Reason", "verify hold"],
    },
    {
      fn: "disarm",
      mutation: /disablePullRequestAutoMerge/u,
      response: {
        disablePullRequestAutoMerge: { pullRequest: { number: 12 } },
      },
      expectedStatus: "disarmed",
      heading: "Auto-Merge Disarmed: PR #12",
      lastRow: ["Reason", "verify hold"],
    },
  ];
  for (const item of cases) {
    const { core, outputs, summaries } = createFakeCore();
    let seenQuery = "";
    const github = {
      async graphql(query) {
        seenQuery = query;
        return item.response;
      },
    };
    await reconcile[item.fn]({
      github,
      core,
      env: {
        PR_NUMBER: "12",
        HEAD_SHA: "abcd1234",
        AUTO_MERGE_REASON: "verify\n|hold",
        MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_12" }),
      },
    });
    assert.match(seenQuery, item.mutation);
    assert.equal(outputs["auto-merge-status"], item.expectedStatus);
    assert.equal(summaries[0].heading.text, item.heading);
    assert.deepEqual(summaries[0].table.at(-1), item.lastRow);
  }
});

test("enqueue, merge, dequeue, and disarm write failure summary and rethrow on error", async () => {
  for (const [fn, expectedHeading] of [
    ["enqueue", "Merge Queue Enqueue Failed: PR #13"],
    ["merge", "Squash-Merge Failed: PR #13"],
    ["dequeue", "Merge Queue Dequeue Failed: PR #13"],
    ["disarm", "Auto-Merge Disarm Failed: PR #13"],
  ]) {
    const { core, summaries } = createFakeCore();
    const github = {
      async graphql() {
        throw new Error("boom\n|err");
      },
    };
    await assert.rejects(
      reconcile[fn]({
        github,
        core,
        env: {
          PR_NUMBER: "13",
          HEAD_SHA: "12345678",
          MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_13" }),
        },
      }),
      /boom/u,
    );
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].heading.text, expectedHeading);
    assert.deepEqual(summaries[0].table[1], ["`failed`", "boom err"]);
  }
});
