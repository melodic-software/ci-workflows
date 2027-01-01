import assert from "node:assert/strict";
import { test } from "node:test";

import { describeUnreviewed } from "#shared/kernel/index.ts";

import { REVIEW_STATUS_CONTEXT, REVIEW_STATUS_TEXT, readReviewResult } from "./review-status.ts";

const LANES = { login: "melodic-automation-lanes[bot]" };
const RUN = "https://github.com/acme/app/actions/runs/77";
const WRITTEN = "2026-11-20T08:00:00Z";
const RESET = "2026-11-27T08:00:00Z";
const status = (description: string, overrides: object = {}) => ({
  context: REVIEW_STATUS_CONTEXT,
  creator: LANES,
  created_at: WRITTEN,
  target_url: RUN,
  description,
  ...overrides,
});
const DOWN = status(describeUnreviewed(`AI review is down until ${RESET}`));
const facts = { releaseOffered: false, runId: 77, writtenAt: WRITTEN };

for (const [name, description, expected] of [
  ["a full pass", REVIEW_STATUS_TEXT.passedInFull, { outcome: "pass", coverage: "full" }],
  ["a pass", REVIEW_STATUS_TEXT.passed, { outcome: "pass", coverage: "part" }],
  ["a pass without AI", REVIEW_STATUS_TEXT.passedWithoutAi, { outcome: "pass", coverage: "none" }],
  ["a failure", REVIEW_STATUS_TEXT.failed, { outcome: "fail" }],
  ["a hold", REVIEW_STATUS_TEXT.held, { outcome: "hold" }],
  [
    "a hold that the label releases",
    REVIEW_STATUS_TEXT.heldUntilLabelRemoval,
    { outcome: "hold", releaseOffered: true },
  ],
  [
    "a hold that waits for approval",
    REVIEW_STATUS_TEXT.asksApproval,
    { outcome: "hold", releaseOffered: true },
  ],
  [
    "an outage of a sensitive change",
    `Waits for approval: security-sensitive change, NOT reviewed, AI review is down until ${RESET}`,
    { outcome: "waiting", resetsAt: RESET },
  ],
  ["an outage without a time", "NOT reviewed: AI review is down.", { outcome: "waiting" }],
  [
    "an outage in the words used before",
    `Waits for quota until ${RESET}`,
    { outcome: "waiting", resetsAt: RESET },
  ],
] as const) {
  test(`reads ${name}`, () => {
    assert.ok(description.length <= 140);
    assert.deepEqual(readReviewResult([status(description)]), { ...facts, ...expected });
  });
}

test("finds the reset time of a refusal behind statuses that no review wrote", () => {
  const later = [
    "Waits for a person: label needs-human",
    "NOT reviewed: workflows are paused. Review locally before merging.",
    "Review outcome: approved",
    "No review needed: release pull request",
  ].map((description) => status(description, { created_at: "2026-12-20T08:00:00Z" }));
  const result = readReviewResult([...later, DOWN]);
  assert.equal(result?.outcome, "waiting");
  assert.equal(result?.resetsAt, RESET);
  assert.equal(result?.writtenAt, WRITTEN);
});

test("the newest result counts, and remembers that its hold offered a release", () => {
  const hold = status(REVIEW_STATUS_TEXT.heldUntilLabelRemoval);
  const failed = status(REVIEW_STATUS_TEXT.failed);
  assert.deepEqual(readReviewResult([failed, hold]), {
    ...facts,
    outcome: "fail",
    releaseOffered: true,
  });
  assert.equal(readReviewResult([DOWN, hold])?.releaseOffered, false);
  assert.equal(readReviewResult([status(REVIEW_STATUS_TEXT.held), hold])?.releaseOffered, false);
});

test("ignores another author, another status and unknown text", () => {
  for (const ignored of [
    status(REVIEW_STATUS_TEXT.passed, { creator: { login: "someone" } }),
    status(REVIEW_STATUS_TEXT.passed, { creator: null }),
    status(REVIEW_STATUS_TEXT.passed, { context: "CI Status" }),
    status("Review outcome: pass!"),
    status("", { description: null }),
  ]) {
    assert.equal(readReviewResult([ignored]), undefined);
  }
  assert.equal(readReviewResult([]), undefined);
});
