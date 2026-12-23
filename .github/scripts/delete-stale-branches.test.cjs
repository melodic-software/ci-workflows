"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const load = (name) =>
  import(
    pathToFileURL(
      path.join(__dirname, "../actions/delete-stale-branches", name),
    ).href
  );

const REPO = "acme/demo";
const SHA = "a".repeat(40);
const candidate = {
  name: "work-resolve-issue/issue-12-345-1",
  sha: SHA,
  rule: "pr-merged",
  issue: 12,
  pr: 34,
};

async function capOf(raw) {
  const { plan } = await load("cleanup.mjs");
  const { summary } = await plan(
    { REPOSITORY: REPO, MAX_DELETES_PER_RUN: raw },
    {
      call: async (_method, apiPath) =>
        apiPath === `/repos/${REPO}` ? { default_branch: "main" } : [],
      log: () => {},
    },
  );
  return Number(/Cap (\d+)\./u.exec(summary)[1]);
}

test("the delete cap accepts 0 to 100 and falls back to 25", async () => {
  const raws = [undefined, "", "0", "7", "100", "101", "-1", "1.5", "abc"];
  assert.deepEqual(
    await Promise.all(raws.map(capOf)),
    [25, 25, 0, 7, 100, 25, 25, 25, 25],
  );
});

test("the delete stage refuses a candidate list over the cap", async () => {
  const { remove } = await load("cleanup.mjs");
  await assert.rejects(
    remove(
      { REPOSITORY: REPO, DRY_RUN: "false", MAX_DELETES_PER_RUN: "0" },
      {
        call: async () => ({ default_branch: "main", node_id: "R_1" }),
        list: { repo: REPO, planned: [candidate] },
        log: () => {},
      },
    ),
    /over the cap of 0/u,
  );
});

test("laneIssue reads the issue number of a lane branch only", async () => {
  const { laneIssue } = await load("rules.mjs");
  const names = [
    candidate.name,
    "work-resolve-issue/issue-0-345-1",
    "work-resolve-issue/issue-12-345",
    "work-resolve-issue/issue-12-345-1\n",
    "x/work-resolve-issue/issue-12-345-1",
    "work-unblock/issue-12-345-1",
    undefined,
  ];
  assert.deepEqual(names.map(laneIssue), [
    12,
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
});

async function removeWith(tipAfterFailure) {
  const { remove } = await load("cleanup.mjs");
  let tipReads = 0;
  const ledger = [];
  const call = async (method, apiPath) => {
    if (method === "POST") throw new Error("refused");
    if (apiPath === `/repos/${REPO}`)
      return { default_branch: "main", node_id: "R_1" };
    if (apiPath.includes("/git/ref/heads/")) {
      tipReads += 1;
      return tipReads === 1 ? { object: { sha: SHA } } : tipAfterFailure();
    }
    return [];
  };
  const result = await remove(
    { REPOSITORY: REPO, DRY_RUN: "false" },
    {
      call,
      clock: () => "now",
      list: { repo: REPO, planned: [candidate] },
      append: (entry) => ledger.push(entry),
      log: () => {},
    },
  );
  return { ...result, ledger };
}

test("a refused delete is reported as moved or failed from the tip read after it", async () => {
  const failedReason = "the delete failed: refused";
  const same = await removeWith(() => ({ object: { sha: SHA } }));
  assert.equal(same.skipped[0].reason, failedReason);
  assert.equal(same.ledger[1].reason, failedReason);

  const unread = await removeWith(() => {
    throw new Error("down");
  });
  assert.equal(unread.skipped[0].reason, failedReason);
  assert.equal(unread.ledger.length, 1);

  const gone = await removeWith(() => null);
  assert.equal(
    gone.skipped[0].reason,
    "the tip moved to nothing before the delete; GitHub refused it",
  );
});
