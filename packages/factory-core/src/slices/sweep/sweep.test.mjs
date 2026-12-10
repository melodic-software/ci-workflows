import assert from "node:assert/strict";
import { test } from "node:test";

import {
  aggregateBufferedFindings,
  DEFAULT_CONWIP_HIGH_WATER,
  DEFAULT_CONWIP_LOW_WATER,
  evaluateConwipReplenishment,
  evaluateSimplifyCadence,
  isConwipBypassEligible,
  matchOutOfScopeProposal,
  parseScopeKnowledgeBase,
} from "./index.mjs";

test("Wave 3.1 CONWIP replenishment enforces L=10/H=25, T25 config gate, and unconditional human/main-red/changelog bypass", () => {
  assert.equal(DEFAULT_CONWIP_LOW_WATER, 10);
  assert.equal(DEFAULT_CONWIP_HIGH_WATER, 25);

  const plan = evaluateConwipReplenishment({
    readyCount: 6,
    lowWater: 10,
    highWater: 25,
    enabled: true,
  });
  assert.equal(plan.shouldReplenish, true);
  assert.equal(plan.targetBatchSize, 19);
  assert.equal(plan.state, "below-low");
  assert.equal(plan.gatedReason, null);

  const inBand = evaluateConwipReplenishment({
    readyCount: 15,
    lowWater: 10,
    highWater: 25,
    enabled: true,
  });
  assert.equal(inBand.shouldReplenish, false);
  assert.equal(inBand.state, "in-band");

  const gatedWithBypass = evaluateConwipReplenishment({
    readyCount: 30,
    lowWater: 10,
    highWater: 25,
    enabled: false,
    pendingBypassCandidates: [
      { number: 1, labels: ["scanner"] },
      { number: 2, labels: [], isHumanAuthored: true },
      { number: 3, labels: ["main-red"] },
      { number: 4, labels: ["upstream-changelog"] },
    ],
  });
  assert.equal(gatedWithBypass.enabled, false);
  assert.equal(gatedWithBypass.shouldReplenish, false);
  assert.equal(gatedWithBypass.gatedReason, "conwip-disabled-until-t25-gate");
  assert.deepEqual(gatedWithBypass.bypassAdmittedNumbers, [2, 3, 4]);

  assert.equal(
    isConwipBypassEligible({ labels: [], isHumanAuthored: true }),
    true,
  );
  assert.equal(isConwipBypassEligible({ labels: ["main-red"] }), true);
  assert.equal(
    isConwipBypassEligible({ labels: ["upstream-changelog"] }),
    true,
  );
  assert.equal(isConwipBypassEligible({ labels: ["changelog"] }), true);
  assert.equal(isConwipBypassEligible({ labels: ["enhancement"] }), false);
});

test("Poteto findings-buffer aggregates recurring smells into 1 root-cause proposal and suppresses .out-of-scope/ & SCOPE.md items", () => {
  const scopeEntries = parseScopeKnowledgeBase({
    ".out-of-scope/2026-12-01-style-nit.md": [
      "ruleId: no-explicit-return-type",
      "paths: fixtures/",
      "reason: Deliberately omitted in fixture contracts",
    ].join("\n"),
    "SCOPE.md": [
      "# Repository Scope",
      "",
      "## Out of Scope",
      "- Legacy `intake-triage-compat` refactoring in `.github/legacy/`",
    ].join("\n"),
  });

  assert.equal(scopeEntries.length, 2);
  assert.equal(
    matchOutOfScopeProposal(
      { ruleId: "no-explicit-return-type", path: "src/a.ts" },
      scopeEntries,
    ).excluded,
    true,
  );
  assert.equal(
    matchOutOfScopeProposal(
      { ruleId: "intake-triage-compat", path: ".github/legacy/x.yml" },
      scopeEntries,
    ).excluded,
    true,
  );

  const aggregated = aggregateBufferedFindings({
    threshold: 3,
    scopeEntries,
    findings: [
      {
        id: "f1",
        ruleId: "bare-issue-heading",
        category: "lint",
        path: "a.md",
        message: "bare #123 at col 0",
      },
      {
        id: "f2",
        ruleId: "bare-issue-heading",
        category: "lint",
        path: "b.md",
        message: "bare #456 at col 0",
      },
      {
        id: "f3",
        ruleId: "bare-issue-heading",
        category: "lint",
        path: "c.md",
        message: "bare #789 at col 0",
      },
      {
        id: "f4",
        ruleId: "unused-helper",
        category: "architecture",
        path: "src/x.mjs",
        message: "unused export",
      },
      {
        id: "f5",
        ruleId: "no-explicit-return-type",
        category: "lint",
        path: "fixtures/demo.ts",
        message: "declined style rule",
      },
    ],
  });

  assert.equal(aggregated.proposals.length, 1);
  assert.equal(aggregated.proposals[0]?.ruleId, "bare-issue-heading");
  assert.equal(aggregated.proposals[0]?.occurrenceCount, 3);
  assert.equal(aggregated.proposals[0]?.kind, "root-cause-fix");
  assert.deepEqual(aggregated.proposals[0]?.affectedPaths, [
    "a.md",
    "b.md",
    "c.md",
  ]);
  assert.deepEqual(aggregated.suppressedOutOfScopeIds, ["f5"]);
  assert.equal(aggregated.bufferedGroups.length, 1);
  assert.equal(aggregated.bufferedGroups[0]?.remainingToThreshold, 2);

  assert.deepEqual(
    parseScopeKnowledgeBase(
      {
        "docs/declined-kb/rule.md": "ruleId: custom-declined-rule\n",
        ".out-of-scope/ignored.md": "ruleId: default-path-rule\n",
      },
      ["docs/declined-kb"],
    ).map((entry) => entry.source),
    ["docs/declined-kb/rule.md"],
  );
  assert.deepEqual(
    parseScopeKnowledgeBase(
      {
        ".out-of-scope/ignored.md": "ruleId: default-path-rule\n",
        "SCOPE.md": "## Out of Scope\n- `bar`\n",
      },
      [],
    ),
    [],
  );
});

test("evaluateSimplifyCadence supports pre-review, post-merge-count, and post-merge-interval triggers", () => {
  const preReview = evaluateSimplifyCadence({
    trigger: "pre-review",
    mergesSinceSweep: 20,
  });
  assert.equal(preReview.shouldRunPostMerge, false);
  assert.equal(preReview.preReviewEnabled, true);

  const countDue = evaluateSimplifyCadence({
    trigger: "post-merge-count",
    everyMerges: 10,
    mergesSinceSweep: 10,
  });
  assert.equal(countDue.shouldRunPostMerge, true);
  assert.match(countDue.reason, /merge-count-reached:10\/10/u);

  const countWait = evaluateSimplifyCadence({
    trigger: "post-merge-count",
    everyMerges: 10,
    mergesSinceSweep: 4,
  });
  assert.equal(countWait.shouldRunPostMerge, false);

  const intervalDue = evaluateSimplifyCadence({
    trigger: "post-merge-interval",
    intervalHours: 12,
    mergesSinceSweep: 2,
    lastSweepTimestampIso: "2026-12-04T00:00:00Z",
    nowIso: "2026-12-04T13:30:00Z",
  });
  assert.equal(intervalDue.shouldRunPostMerge, true);
  assert.equal(intervalDue.elapsedHours, 13.5);

  const intervalWait = evaluateSimplifyCadence({
    trigger: "post-merge-interval",
    intervalHours: 12,
    mergesSinceSweep: 2,
    lastSweepTimestampIso: "2026-12-04T06:00:00Z",
    nowIso: "2026-12-04T13:30:00Z",
  });
  assert.equal(intervalWait.shouldRunPostMerge, false);

  const openPrBlocks = evaluateSimplifyCadence({
    trigger: "post-merge-interval",
    intervalHours: 1,
    mergesSinceSweep: 5,
    lastSweepTimestampIso: "2026-12-01T00:00:00Z",
    nowIso: "2026-12-04T13:30:00Z",
    hasOpenSweepPr: true,
  });
  assert.equal(openPrBlocks.shouldRunPostMerge, false);
  assert.equal(openPrBlocks.reason, "open-sweep-pr-exists");
});

test("evaluateSimplifyCadence skips same-head max-turns, failed, and clean checkpoints until main advances", () => {
  const headA = "a".repeat(40);
  const headB = "b".repeat(40);

  for (const status of ["max-turns", "failed", "clean"]) {
    const blocked = evaluateSimplifyCadence({
      trigger: "post-merge-count",
      everyMerges: 15,
      mergesSinceSweep: 25,
      headSha: headA,
      lastCheckpoint: {
        headSha: headA.toUpperCase(),
        status,
        recordedAt: "2026-12-09T00:00:00Z",
      },
    });
    assert.equal(blocked.shouldRunPostMerge, false);
    assert.equal(blocked.reason, `checkpoint-${status}-same-head`);
  }

  const advancedAfterMaxTurns = evaluateSimplifyCadence({
    trigger: "post-merge-count",
    everyMerges: 15,
    mergesSinceSweep: 16,
    headSha: headB,
    lastCheckpoint: {
      headSha: headA,
      status: "max-turns",
      recordedAt: "2026-12-09T00:00:00Z",
    },
  });
  assert.equal(advancedAfterMaxTurns.shouldRunPostMerge, true);
  assert.match(advancedAfterMaxTurns.reason, /merge-count-reached:16\/15/u);

  const openedNotBlockedWhenNoOpenPr = evaluateSimplifyCadence({
    trigger: "post-merge-count",
    everyMerges: 15,
    mergesSinceSweep: 15,
    headSha: headA,
    lastCheckpoint: {
      headSha: headA,
      status: "opened",
      recordedAt: "2026-12-09T00:00:00Z",
    },
  });
  assert.equal(openedNotBlockedWhenNoOpenPr.shouldRunPostMerge, true);
});
