import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateAutoMergeEligibility } from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const VALID_STATUSES = new Set([
  "eligible",
  "already-armed",
  "already-queued",
  "enqueue",
  "merge",
  "disarm",
  "dequeue",
  "skipped",
]);
const FORWARD_WRITE_STATUSES = new Set(["eligible", "enqueue", "merge"]);
const READY_MERGE_STATES = new Set(["CLEAN", "UNSTABLE", "HAS_HOOKS"]);

/**
 * @param {string} gate
 * @param {string} mergeStateStatus
 * @param {boolean} hasMergeQueue
 * @param {boolean} isInMergeQueue
 * @param {boolean} autoMergeEnabled
 */
function buildPrInput(
  gate,
  mergeStateStatus,
  hasMergeQueue,
  isInMergeQueue,
  autoMergeEnabled,
) {
  return {
    id: "PR_kwDOExample123",
    state: gate === "closed" ? "CLOSED" : "OPEN",
    isDraft: gate === "draft",
    isCrossRepository: gate === "fork",
    headRepoFullName: gate === "fork" ? "external/repo" : "acme/repo",
    baseRepoFullName: "acme/repo",
    headRefOid: gate === "stale-sha" ? SHA_B : SHA_A,
    mergeStateStatus,
    isInMergeQueue,
    hasMergeQueue,
    autoMergeEnabled,
    labels: gate === "hold-label" ? ["do-not-merge"] : [],
    labelsTruncated: gate === "labels-truncated",
    unresolvedThreadCount: gate === "unresolved-thread" ? 1 : 0,
    reviewThreadsTruncated: gate === "threads-truncated",
  };
}

test("FSM invariant: evaluateAutoMergeEligibility exhaustive 3,456-state merge-gate and kill-switch proof", () => {
  const outcomes = ["pass", "hold", "fail"];
  const prGates = [
    "clean",
    "fork",
    "draft",
    "closed",
    "stale-sha",
    "hold-label",
    "unresolved-thread",
    "labels-truncated",
    "threads-truncated",
  ];
  const mergeStates = ["CLEAN", "UNSTABLE", "HAS_HOOKS", "BLOCKED"];
  const bools = [false, true];
  let statesChecked = 0;

  for (const mergeEnabled of bools) {
    for (const pipelineOutcome of outcomes) {
      for (const verifyHold of bools) {
        for (const prGate of prGates) {
          for (const mergeStateStatus of mergeStates) {
            for (const hasMergeQueue of bools) {
              for (const isInMergeQueue of bools) {
                for (const autoMergeEnabled of bools) {
                  const pr = buildPrInput(
                    prGate,
                    mergeStateStatus,
                    hasMergeQueue,
                    isInMergeQueue,
                    autoMergeEnabled,
                  );
                  const res = evaluateAutoMergeEligibility({
                    mergeEnabled,
                    pipelineOutcome,
                    verifyHold,
                    headSha: SHA_A,
                    pr,
                  });
                  statesChecked += 1;

                  assert.equal(VALID_STATUSES.has(res.status), true);

                  if (!mergeEnabled) {
                    assert.equal(res.status, "skipped");
                    assert.equal(res.shouldEnable, false);
                    assert.equal(res.shouldDisable, false);
                    assert.equal(res.shouldDequeue, false);
                    assert.equal(res.shouldEnqueue, false);
                    assert.equal(res.shouldMerge, false);
                    assert.equal(res.mutation, null);
                    continue;
                  }

                  const hasBlocker =
                    pipelineOutcome !== "pass" ||
                    verifyHold ||
                    prGate !== "clean";

                  if (hasBlocker) {
                    assert.equal(
                      FORWARD_WRITE_STATUSES.has(res.status),
                      false,
                      `blocked state (${pipelineOutcome}/${prGate}) must never authorize forward write`,
                    );
                    assert.equal(res.shouldEnable, false);
                    assert.equal(res.shouldEnqueue, false);
                    assert.equal(res.shouldMerge, false);

                    if (prGate !== "closed" && isInMergeQueue) {
                      assert.equal(res.status, "dequeue");
                      assert.equal(res.shouldDequeue, true);
                      assert.ok(res.mutation !== null);
                    } else if (prGate !== "closed" && autoMergeEnabled) {
                      assert.equal(res.status, "disarm");
                      assert.equal(res.shouldDisable, true);
                      assert.ok(res.mutation !== null);
                    } else {
                      assert.equal(res.status, "skipped");
                      assert.equal(res.mutation, null);
                    }
                    continue;
                  }

                  if (isInMergeQueue) {
                    assert.equal(res.status, "already-queued");
                    assert.equal(res.mutation, null);
                  } else if (READY_MERGE_STATES.has(mergeStateStatus)) {
                    const expectedStatus = hasMergeQueue ? "enqueue" : "merge";
                    assert.equal(res.status, expectedStatus);
                    if (res.mutation === null) {
                      assert.fail("expected forward merge/enqueue mutation");
                    }
                    assert.equal(res.mutation.variables.expectedHeadOid, SHA_A);
                  } else if (autoMergeEnabled) {
                    assert.equal(res.status, "already-armed");
                    assert.equal(res.mutation, null);
                  } else {
                    assert.equal(res.status, "eligible");
                    if (res.mutation === null) {
                      assert.fail("expected auto-merge enable mutation");
                    }
                    assert.equal(res.mutation.variables.expectedHeadOid, SHA_A);
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 3456);
});

test("FSM invariant: auto-merge state transitions reach idempotent fixed points after apply", () => {
  const initialArm = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pr: buildPrInput("clean", "BLOCKED", false, false, false),
  });
  assert.equal(initialArm.status, "eligible");

  const reAppliedArm = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pr: buildPrInput("clean", "BLOCKED", false, false, true),
  });
  assert.equal(reAppliedArm.status, "already-armed");
  assert.equal(reAppliedArm.mutation, null);

  const initialEnqueue = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pr: buildPrInput("clean", "CLEAN", true, false, false),
  });
  assert.equal(initialEnqueue.status, "enqueue");

  const reAppliedEnqueue = evaluateAutoMergeEligibility({
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: SHA_A,
    pr: buildPrInput("clean", "CLEAN", true, true, false),
  });
  assert.equal(reAppliedEnqueue.status, "already-queued");
  assert.equal(reAppliedEnqueue.mutation, null);
});
