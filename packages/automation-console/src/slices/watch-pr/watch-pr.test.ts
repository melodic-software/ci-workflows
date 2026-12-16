import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isCiRegression,
  isOwnerGateIsolated,
  reduceWatchPrState,
} from "./index.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function rawPr(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number: 10,
    headSha: SHA_A,
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    checks: [{ name: "CI Status", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviewThreads: [],
    priorCommitRollups: ["SUCCESS"],
    ...overrides,
  };
}

test("watch-pr pure reducer isolates owner gate, flags hadPreviousPassingCi regressions, and ranks tier-major frontier", () => {
  const s1 = reduceWatchPrState(
    null,
    [
      rawPr({ number: 10, headSha: SHA_A }),
      rawPr({
        number: 11,
        headSha: SHA_B,
        checks: [
          { name: "CI Status", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "Code Review Gate", status: "IN_PROGRESS", conclusion: null },
        ],
      }),
      rawPr({
        number: 12,
        headSha: SHA_B,
        mergeable: "CONFLICTING",
        reviewThreads: [{ id: "t1", isResolved: false }],
        checks: [
          { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      }),
    ],
    "2026-12-03T12:00:00Z",
  );

  assert.equal(s1.sequence, 1);
  assert.equal(s1.terminal, false);
  assert.equal(s1.frontier.frontierPr, 11);
  assert.deepEqual(s1.ownerGatePendingPrs, [11]);
  const v1 = s1.frontier.verdicts[1];
  assert.ok(v1 !== undefined);
  assert.equal(isOwnerGateIsolated(v1), true);
  assert.equal(s1.frontier.verdicts[2]?.status, "BLOCKED");
  assert.equal(s1.frontier.verdicts[2]?.tier, "conflicts");
  assert.equal(s1.frontier.verdicts[2]?.exitCode, 2);

  const s2 = reduceWatchPrState(
    s1,
    [
      rawPr({ number: 10 }),
      rawPr({
        number: 11,
        checks: [
          { name: "CI Status", status: "COMPLETED", conclusion: "FAILURE" },
          {
            name: "Code Review Gate",
            status: "COMPLETED",
            conclusion: "SUCCESS",
          },
        ],
        priorCommitRollups: ["SUCCESS"],
      }),
      rawPr({ number: 12 }),
    ],
    "2026-12-03T12:01:00Z",
  );

  assert.equal(s2.sequence, 2);
  assert.equal(s2.terminal, true);
  assert.deepEqual(s2.ciRegressions, [11]);
  const v2 = s2.frontier.verdicts[1];
  assert.ok(v2 !== undefined);
  assert.equal(isCiRegression(v2), true);
  assert.equal(s2.transitions.length, 2);
  assert.equal(s2.transitions[0]?.prNumber, 11);
  assert.equal(s2.transitions[0]?.previousStatus, "WAITING");
  assert.equal(s2.transitions[0]?.nextStatus, "BLOCKED");
  assert.equal(s2.transitions[0]?.ciRegressed, true);
});
