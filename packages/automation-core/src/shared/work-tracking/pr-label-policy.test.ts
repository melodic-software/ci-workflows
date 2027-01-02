import assert from "node:assert/strict";
import { test } from "node:test";

import {
  doesLabelRemovalStartReview,
  findBlockingPrLabel,
  hasHumanHoldLabel,
  hasIssueHoldLabel,
  MERGE_HOLD_LABELS,
  PR_LABEL_POLICIES,
  type PrLaneAction,
  RUN_IMPLEMENT_LABEL,
} from "./index.ts";

const ACTIONS: readonly PrLaneAction[] = ["reviewOnPush", "reviewOnUnlabel", "unblock", "merge"];

const ISSUE_HOLDS = [
  "do-not-merge",
  "needs-human",
  "needs-owner-decision",
  "needs-session",
  "security: outside-actor",
  "session-owned",
  "wip",
];

test("each label stops exactly these actions", () => {
  const blocked = Object.fromEntries(
    PR_LABEL_POLICIES.map(({ label }) => [
      label,
      ACTIONS.filter((action) => findBlockingPrLabel([label], action) !== null).join(" "),
    ]),
  );
  assert.deepEqual(blocked, {
    "session-owned": "unblock",
    "do-not-merge": "reviewOnPush reviewOnUnlabel unblock merge",
    "needs-human": "unblock merge",
    "needs-session": "unblock merge",
    "needs-owner-decision": "unblock merge",
    "security: outside-actor": "unblock merge",
    wip: "unblock merge",
    "do-not-unblock": "unblock",
    "no-auto-unblock": "unblock",
  });
});

test("only a session-owned pull request has its own stop reason, also beside another hold", () => {
  assert.equal(
    findBlockingPrLabel(["needs-human", "session-owned"], "unblock")?.stopReason,
    "session-owned-pr",
  );
  assert.equal(findBlockingPrLabel(["needs-human"], "unblock")?.stopReason, "hold-label-present");
});

test("labels are read as names or GitHub label objects, and anything else stops nothing", () => {
  for (const labels of [["  Do-Not-Merge "], [{ name: "Do-Not-Merge" }]]) {
    assert.equal(findBlockingPrLabel(labels, "merge")?.label, "do-not-merge");
  }
  for (const labels of [undefined, "do-not-merge", [null, {}, 7], ["not-do-not-merge"]]) {
    assert.equal(findBlockingPrLabel(labels, "merge"), null);
  }
});

test("removing do-not-merge or needs-human starts a review", () => {
  const starting = PR_LABEL_POLICIES.filter(({ label }) =>
    doesLabelRemovalStartReview({ name: label }),
  );
  assert.deepEqual(
    starting.map(({ label }) => label),
    ["do-not-merge", "needs-human"],
  );
});

test("exactly these of all known labels hold an issue", () => {
  const known = new Set([
    ...PR_LABEL_POLICIES.map(({ label }) => label),
    ...ISSUE_HOLDS,
    RUN_IMPLEMENT_LABEL,
  ]);
  const holding = [...known].filter((label) => hasIssueHoldLabel([label]));
  assert.deepEqual(new Set(holding), new Set(ISSUE_HOLDS));
});

test("a session-owned pull request can merge, while a session-owned issue is held", () => {
  assert.equal(MERGE_HOLD_LABELS.includes("session-owned"), false);
  assert.equal(hasHumanHoldLabel(["session-owned"]), false);
  assert.equal(hasIssueHoldLabel(["session-owned"]), true);
});
