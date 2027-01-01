"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { pullRequestNode, runCollect } = require("./collect-unblock-context-fixtures.cjs");

const PAGE_SIZE = 100;

const thread = (index) => ({
  id: `T_${index}`,
  isResolved: false,
  path: "a.ts",
  line: 1,
  comments: {
    nodes: [
      {
        author: { __typename: "User", login: "member" },
        authorAssociation: "MEMBER",
        body: `Finding ${index}`,
      },
    ],
  },
});

async function collectThreads(count) {
  const cursors = [];
  const messages = [];
  const payload = await runCollect({
    env: { PR_NUMBER: "42", UNBLOCK_ENABLED: "true" },
    core: { info: (message) => messages.push(message) },
    graphql: async (query, { cursor }) => {
      if (!query.includes("reviewThreads")) {
        return { repository: { pullRequest: pullRequestNode() } };
      }
      cursors.push(cursor);
      const start = Number(cursor ?? 0);
      const end = Math.min(start + PAGE_SIZE, count);
      const nodes = Array.from({ length: end - start }, (_, index) => thread(start + index));
      const pageInfo = { hasNextPage: end < count, endCursor: String(end) };
      return { repository: { pullRequest: { reviewThreads: { pageInfo, nodes } } } };
    },
  });
  return { cursors, messages, payload };
}

test("collectUnblockContext reads the review threads of every page", async () => {
  const { cursors, messages, payload } = await collectThreads(250);
  assert.deepEqual(cursors, [null, "100", "200"]);
  assert.deepEqual(
    payload.unresolvedThreads.map(({ id }) => id),
    Array.from({ length: 250 }, (_, index) => `T_${index}`),
  );
  assert.equal(payload.unresolvedThreadCount, 250);
  assert.equal(payload.reviewThreadsTruncated, false);
  assert.deepEqual(messages, []);
});

test("collectUnblockContext stops at the page limit and records that threads are missing", async () => {
  const atLimit = await collectThreads(2000);
  assert.equal(atLimit.cursors.length, 20);
  assert.equal(atLimit.payload.reviewThreadsTruncated, false);

  const overLimit = await collectThreads(2001);
  assert.equal(overLimit.cursors.length, 20);
  assert.equal(overLimit.payload.unresolvedThreadCount, 2000);
  assert.equal(overLimit.payload.reviewThreadsTruncated, true);
  assert.deepEqual(overLimit.messages, [
    "Read only the first 2000 review threads (max-pages-reached).",
  ]);
});
