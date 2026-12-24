"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  PUBLISH_TIME,
  assertQuiet,
  callNames,
  fakeGithub,
  octokitShapedErrorCarryingTargetContent,
  runPublish,
  withPrepared,
} = require("./standards-sync-fixtures.cjs");

const PULL_URL = "https://example.test/pull/17";
const STALE_BRANCH = {
  branchHead: "d".repeat(40),
  headCommit: { tree: { sha: "f".repeat(40) }, parents: [{ sha: "e".repeat(40) }] },
};
const refusal = (message = "Repository rule violations found") =>
  Object.assign(new Error(message), { status: 422 });
const syncPull = (fields) => ({
  number: 17,
  url: PULL_URL,
  state: "OPEN",
  mergedAt: null,
  headRefOid: STALE_BRANCH.branchHead,
  isInMergeQueue: false,
  headRepositoryOwner: { login: "fixture-owner" },
  timelineItems: { nodes: [] },
  ...fields,
});
const queuedPull = syncPull({ isInMergeQueue: true });
const mergedPull = (mergedAt, fields) =>
  syncPull({ state: "MERGED", mergedAt: new Date(mergedAt).toISOString(), ...fields });
const publishOnStaleBranch = (options, publishOptions) =>
  withPrepared((root, prepared) =>
    runPublish(root, prepared, fakeGithub({ ...STALE_BRANCH, ...options }), publishOptions),
  );
const branchAndPullWrites = (calls) =>
  callNames(calls).filter((name) => /^(?:deleteRef|createRef|pulls\.|addLabels)/u.test(name));

function assertDeferred(run, state) {
  assertQuiet(run.logs);
  assert.doesNotMatch(run.logs, /failed: |warning: /u);
  assert.match(
    run.logs,
    new RegExp(`summary: Deferred sync for fixture-owner/fixture-repo: #17 .*state: ${state}`, "u"),
  );
  assert.match(run.logs, /next nightly run of Maintenance Sync Standards/u);
  assert.deepEqual(branchAndPullWrites(run.calls), []);
  assert.equal(callNames(run.calls).filter((name) => name === "graphql").length, 1);
  assert.equal(run.outputs["pull-request-number"], undefined);
  assert.equal(run.outputs["pull-request-operation"], "none");
}

function assertFailed(run, reason) {
  assertQuiet(run.logs);
  assert.doesNotMatch(run.logs, /Deferred sync/u);
  assert.match(run.logs, reason);
  assert.deepEqual(branchAndPullWrites(run.calls), []);
}

const UPDATE_FAILED = /failed: Publishing the sync PR stopped: update sync branch failed \(HTTP/u;
const BRANCH_MOVED = /failed: Publishing the sync PR stopped: the sync branch moved from/u;

test("an update refused because the pull request entered the merge queue defers the sync", async () => {
  assertDeferred(
    await publishOnStaleBranch({ updateRefError: refusal(), queueStates: [queuedPull] }),
    "queued",
  );
});

test("a deferral outside the standards sync names the workflow that repeats it", async () => {
  const { logs } = await publishOnStaleBranch(
    { updateRefError: refusal(), queueStates: [queuedPull] },
    { env: { GITHUB_WORKFLOW: "Fixture Relock" } },
  );
  assert.match(logs, /summary: Deferred sync .*next run of Fixture Relock/u);
  assert.match(logs, /start Fixture Relock by hand/u);
  assert.doesNotMatch(logs, /Maintenance Sync Standards|nightly/u);
});

test("a queued pull request keeps its branch when the refusal names a protected ref", async () => {
  assertDeferred(
    await publishOnStaleBranch({
      updateRefError: refusal("Cannot update this protected ref."),
      queueStates: [queuedPull],
    }),
    "queued",
  );
});

test("an update refused because the pull request merged during the run defers the sync", async () => {
  assertDeferred(
    await publishOnStaleBranch({
      updateRefError: refusal(),
      queueStates: [mergedPull(PUBLISH_TIME)],
    }),
    "merged",
  );
});

const mergedBeforeTheStep = mergedPull(PUBLISH_TIME - 1500);

test("a branch deleted by a merge just before the publish step defers the sync", async () => {
  const run = await publishOnStaleBranch({
    refAfterRead: null,
    queueStates: [mergedBeforeTheStep],
  });
  assertDeferred(run, "merged");
  assert.ok(!callNames(run.calls).includes("updateRef"));
});

test("an update refused because a merge deleted the branch defers the sync", async () => {
  assertDeferred(
    await publishOnStaleBranch({
      updateRefError: refusal("Reference does not exist"),
      queueStates: [mergedBeforeTheStep],
    }),
    "merged",
  );
});

test("a merge of another commit does not excuse a deleted branch", async () => {
  assertFailed(
    await publishOnStaleBranch({
      refAfterRead: null,
      queueStates: [mergedPull(PUBLISH_TIME, { headRefOid: "9".repeat(40) })],
    }),
    BRANCH_MOVED,
  );
});

test("a refused update still fails while the pull request is open outside the queue", async () => {
  assertFailed(
    await publishOnStaleBranch({ updateRefError: refusal(), queueStates: [syncPull()] }),
    UPDATE_FAILED,
  );
});

test("a pull request that merged before the run does not excuse a refused update", async () => {
  assertFailed(
    await publishOnStaleBranch({
      updateRefError: refusal(),
      queueStates: [mergedPull(PUBLISH_TIME - 60_000)],
    }),
    UPDATE_FAILED,
  );
});

test("a branch deleted without a merge still fails", async () => {
  assertFailed(await publishOnStaleBranch({ refAfterRead: null }), BRANCH_MOVED);
});

test("a server error is no refusal and fails without reading the queue", async () => {
  const run = await publishOnStaleBranch({
    updateRefError: octokitShapedErrorCarryingTargetContent({}),
    queueStates: [queuedPull],
  });
  assertFailed(run, UPDATE_FAILED);
  assert.ok(!callNames(run.calls).includes("graphql"));
});

for (const message of ["Repository rule violations found", "Cannot update this protected ref."]) {
  test(`an unreadable queue state fails the run and keeps the branch: ${message}`, async () => {
    const run = await publishOnStaleBranch({
      updateRefError: refusal(message),
      queueStates: octokitShapedErrorCarryingTargetContent({}),
    });
    assertFailed(run, UPDATE_FAILED);
    assert.match(run.logs, /warning: Could not read the merge-queue state/u);
  });
}
