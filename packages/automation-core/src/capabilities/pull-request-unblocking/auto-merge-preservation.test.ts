import assert from "node:assert/strict";
import test from "node:test";
import {
  type AutoMergeRearmInput,
  normalizePullRequestMergeMethod,
  planAutoMergeRearm,
  rearmAutoMergeAfterPush,
  snapshotPrAutoMergeState,
} from "./auto-merge-preservation.ts";

const NEW_SHA = "b".repeat(40);

test("normalizePullRequestMergeMethod accepts SQUASH/MERGE/REBASE case-insensitively and rejects invalid values", () => {
  assert.equal(normalizePullRequestMergeMethod("SQUASH"), "SQUASH");
  assert.equal(normalizePullRequestMergeMethod(" merge "), "MERGE");
  assert.equal(normalizePullRequestMergeMethod("rebase"), "REBASE");
  assert.equal(normalizePullRequestMergeMethod(""), undefined);
  assert.equal(normalizePullRequestMergeMethod("FAST_FORWARD"), undefined);
  assert.equal(normalizePullRequestMergeMethod(null), undefined);
  assert.equal(normalizePullRequestMergeMethod(undefined), undefined);
});

test("snapshotPrAutoMergeState normalizes GraphQL pullRequest nodes and eval payloads accurately", () => {
  assert.deepEqual(
    snapshotPrAutoMergeState({
      id: "PR_kwDO123",
      isInMergeQueue: true,
      autoMergeRequest: { mergeMethod: "REBASE" },
    }),
    {
      pullRequestId: "PR_kwDO123",
      isInMergeQueue: true,
      autoMergeEnabled: true,
      mergeMethod: "REBASE",
    },
  );

  assert.deepEqual(
    snapshotPrAutoMergeState({
      prNodeId: "PR_kwDO456",
      isInMergeQueue: false,
      autoMergeRequest: null,
    }),
    {
      pullRequestId: "PR_kwDO456",
      isInMergeQueue: false,
      autoMergeEnabled: false,
    },
  );

  assert.deepEqual(
    snapshotPrAutoMergeState({
      pullRequestId: "PR_kwDO789",
      isInMergeQueue: false,
      autoMergeEnabled: true,
      autoMergeMethod: "MERGE",
    }),
    {
      pullRequestId: "PR_kwDO789",
      isInMergeQueue: false,
      autoMergeEnabled: true,
      mergeMethod: "MERGE",
    },
  );

  assert.deepEqual(snapshotPrAutoMergeState(null), {
    pullRequestId: "",
    isInMergeQueue: false,
    autoMergeEnabled: false,
  });
});

test("planAutoMergeRearm preserves exact SQUASH/MERGE/REBASE methods and refuses disabled, queued, or invalid inputs", () => {
  for (const method of ["SQUASH", "MERGE", "REBASE"] as const) {
    const plan = planAutoMergeRearm({
      state: {
        pullRequestId: "PR_kwDO100",
        isInMergeQueue: false,
        autoMergeEnabled: true,
        mergeMethod: method,
      },
      newHeadOid: NEW_SHA.toUpperCase(),
    });
    assert.deepEqual(plan, {
      shouldRearm: true,
      pullRequestId: "PR_kwDO100",
      mergeMethod: method,
      expectedHeadOid: NEW_SHA,
    });
  }

  assert.equal(
    planAutoMergeRearm({
      state: {
        pullRequestId: "PR_kwDO100",
        isInMergeQueue: false,
        autoMergeEnabled: false,
      },
      newHeadOid: NEW_SHA,
    }).shouldRearm,
    false,
  );

  assert.equal(
    planAutoMergeRearm({
      state: {
        pullRequestId: "PR_kwDO100",
        isInMergeQueue: true,
        autoMergeEnabled: true,
        mergeMethod: "SQUASH",
      },
      newHeadOid: NEW_SHA,
    }).shouldRearm,
    false,
  );

  assert.equal(
    planAutoMergeRearm({
      state: {
        pullRequestId: "",
        isInMergeQueue: false,
        autoMergeEnabled: true,
        mergeMethod: "SQUASH",
      },
      newHeadOid: NEW_SHA,
    }).shouldRearm,
    false,
  );

  assert.equal(
    planAutoMergeRearm({
      state: {
        pullRequestId: "PR_kwDO100",
        isInMergeQueue: false,
        autoMergeEnabled: true,
      },
      newHeadOid: NEW_SHA,
    }).shouldRearm,
    false,
  );

  assert.equal(
    planAutoMergeRearm({
      state: {
        pullRequestId: "PR_kwDO100",
        isInMergeQueue: false,
        autoMergeEnabled: true,
        mergeMethod: "SQUASH",
      },
      newHeadOid: "not-a-sha",
    }).shouldRearm,
    false,
  );
});

test("rearmAutoMergeAfterPush re-arms enabled PRs, skips disabled PRs without port calls, and captures errors cleanly", async () => {
  const calls: AutoMergeRearmInput[] = [];
  const okPort = {
    async enableAutoMerge(input: AutoMergeRearmInput) {
      calls.push(input);
      return {
        enabledAt: "2026-12-21T14:50:00Z",
        mergeMethod: input.mergeMethod,
      };
    },
  };

  for (const method of ["SQUASH", "MERGE", "REBASE"] as const) {
    const res = await rearmAutoMergeAfterPush({
      state: {
        pullRequestId: "PR_kwDO200",
        isInMergeQueue: false,
        autoMergeEnabled: true,
        mergeMethod: method,
      },
      newHeadOid: NEW_SHA,
      port: okPort,
    });
    assert.deepEqual(res, {
      outcome: "rearmed",
      pullRequestId: "PR_kwDO200",
      mergeMethod: method,
      expectedHeadOid: NEW_SHA,
    });
  }
  assert.deepEqual(
    calls.map((c) => c.mergeMethod),
    ["SQUASH", "MERGE", "REBASE"],
  );

  let disabledCalled = false;
  const skipped = await rearmAutoMergeAfterPush({
    state: {
      pullRequestId: "PR_kwDO200",
      isInMergeQueue: false,
      autoMergeEnabled: false,
    },
    newHeadOid: NEW_SHA,
    port: {
      async enableAutoMerge() {
        disabledCalled = true;
        return {};
      },
    },
  });
  assert.equal(disabledCalled, false);
  assert.equal(skipped.outcome, "skipped");

  const failed = await rearmAutoMergeAfterPush({
    state: {
      pullRequestId: "PR_kwDO200",
      isInMergeQueue: false,
      autoMergeEnabled: true,
      mergeMethod: "SQUASH",
    },
    newHeadOid: NEW_SHA,
    port: {
      async enableAutoMerge() {
        throw new Error(
          "Pull request auto merge is not allowed for this repository",
        );
      },
    },
  });
  assert.equal(failed.outcome, "failed");
  assert.match(failed.warning, /not allowed for this repository/u);
});
