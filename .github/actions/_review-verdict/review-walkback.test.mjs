import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveVerdictCandidate } from "./review-walkback.mjs";

const makeRun = (id, overrides = {}) => ({
  id,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  check_suite_id: id + 100,
  html_url: `https://example.test/runs/${id}`,
  ...overrides,
});

const makeCheck = (id, overrides = {}) => ({
  id,
  status: "completed",
  conclusion: "success",
  ...overrides,
});

const isAfter = (a, b) => a.id > b.id;

describe("resolveVerdictCandidate cancelled verdict walkback", () => {
  test("walks past a first-attempt cancelled run with skipped or unpublished cancelled verdict", () => {
    const older = makeRun(100);
    const newer = makeRun(101, { conclusion: "cancelled" });
    const passCheck = makeCheck(300);

    for (const [verdict, hasPublishedOutcome] of [
      [null, () => true],
      [makeCheck(301, { conclusion: "skipped" }), () => true],
      [makeCheck(301, { conclusion: "cancelled" }), () => false],
    ]) {
      const checks = new Map([
        [100, passCheck],
        [101, verdict],
      ]);
      const resolved = resolveVerdictCandidate({
        latestCheckRun: (run) => checks.get(run.id) ?? null,
        hasPublishedOutcome,
        latest: newer,
        nonSkipped: [older, newer],
        isAfter,
      });
      assert.equal(resolved.kind, "verdict");
      assert.equal(resolved.run.id, 100);
      assert.equal(resolved.sawCancelled, true);
    }
  });

  test("stays blocked when cancelled verdict published an outcome, lacks probe, or is attempt > 1", () => {
    const older = makeRun(100);
    const passCheck = makeCheck(300);

    for (const [label, newer, verdict, hasPublishedOutcome] of [
      [
        "published outcome on cancelled check",
        makeRun(101, { conclusion: "cancelled" }),
        makeCheck(301, { conclusion: "cancelled" }),
        () => true,
      ],
      [
        "missing hasPublishedOutcome probe",
        makeRun(101, { conclusion: "cancelled" }),
        makeCheck(301, { conclusion: "cancelled" }),
        undefined,
      ],
      [
        "rerun attempt > 1",
        makeRun(101, { conclusion: "cancelled", run_attempt: 2 }),
        makeCheck(301, { conclusion: "cancelled" }),
        () => false,
      ],
      [
        "failed verdict check on cancelled run",
        makeRun(101, { conclusion: "cancelled" }),
        makeCheck(301, { conclusion: "failure" }),
        () => false,
      ],
      [
        "in_progress verdict check on cancelled run",
        makeRun(101, { conclusion: "cancelled" }),
        makeCheck(301, { status: "in_progress", conclusion: null }),
        () => false,
      ],
      [
        "timed_out verdict check on cancelled run",
        makeRun(101, { conclusion: "cancelled" }),
        makeCheck(301, { conclusion: "timed_out" }),
        () => false,
      ],
    ]) {
      const checks = new Map([
        [100, passCheck],
        [101, verdict],
      ]);
      const resolved = resolveVerdictCandidate({
        latestCheckRun: (run) => checks.get(run.id) ?? null,
        hasPublishedOutcome,
        latest: newer,
        nonSkipped: [older, newer],
        isAfter,
      });
      assert.equal(resolved.kind, "blocked", label);
      assert.equal(resolved.run.id, 101, label);
    }
  });
});
