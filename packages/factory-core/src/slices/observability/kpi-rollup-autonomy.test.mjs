import assert from "node:assert/strict";
import { test } from "node:test";

import { computeKpiRollup, renderKpiRollupMarkdown } from "./index.mjs";

test("computeKpiRollup separates lane-eligible autonomous merge share from human-authored PRs", () => {
  const events = [
    ...Array.from({ length: 49 }, () => ({
      kind: "pr-merge",
      laneEligible: true,
      humanAuthored: false,
      autonomous: true,
      reverted: false,
    })),
    {
      kind: "pr-merge",
      laneEligible: true,
      humanAuthored: false,
      autonomous: false,
      manualIntervention: true,
      reverted: false,
    },
    ...Array.from({ length: 20 }, () => ({
      kind: "pr-merge",
      laneEligible: false,
      humanAuthored: true,
      autonomous: false,
      reverted: false,
    })),
  ];

  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-09T12:00:00Z",
  });

  assert.equal(rollup.autonomousMerge.totalMerges, 70);
  assert.equal(rollup.autonomousMerge.autonomousMerges, 49);
  assert.equal(rollup.autonomousMerge.humanAssistedMerges, 21);
  assert.equal(rollup.autonomousMerge.autonomousMergeShare, 0.7);
  assert.equal(rollup.autonomousMerge.laneEligibleMerges, 50);
  assert.equal(rollup.autonomousMerge.laneEligibleAutonomousMerges, 49);
  assert.equal(rollup.autonomousMerge.laneEligibleManualMerges, 1);
  assert.equal(rollup.autonomousMerge.humanAuthoredMerges, 20);
  assert.equal(rollup.autonomousMerge.laneEligibleAutonomousMergeShare, 0.98);

  const md = renderKpiRollupMarkdown(rollup);
  assert.match(md, /98\.0%` lane-eligible \(49\/50\)/u);
  assert.match(md, /all-PR `70\.0%` \(49\/70\)/u);
});

test("computeKpiRollup treats manualIntervention:true as non-autonomous and human-authored-only sets as 0 lane-eligible", () => {
  const manualOverride = computeKpiRollup(
    [
      {
        kind: "pr-merge",
        laneEligible: true,
        autonomous: true,
        manualIntervention: true,
        reverted: false,
      },
      {
        kind: "pr-merge",
        laneEligible: true,
        autonomous: true,
        reverted: false,
      },
    ],
    { generatedAt: "2026-12-09T12:00:00Z" },
  );
  assert.equal(manualOverride.autonomousMerge.laneEligibleMerges, 2);
  assert.equal(manualOverride.autonomousMerge.laneEligibleAutonomousMerges, 1);
  assert.equal(manualOverride.autonomousMerge.laneEligibleManualMerges, 1);
  assert.equal(
    manualOverride.autonomousMerge.laneEligibleAutonomousMergeShare,
    0.5,
  );

  const humanOnly = computeKpiRollup(
    [
      { kind: "pr-merge", humanAuthored: true, autonomous: false },
      { kind: "pr-merge", laneEligible: false, autonomous: false },
    ],
    { generatedAt: "2026-12-09T12:00:00Z" },
  );
  assert.equal(humanOnly.autonomousMerge.totalMerges, 2);
  assert.equal(humanOnly.autonomousMerge.laneEligibleMerges, 0);
  assert.equal(humanOnly.autonomousMerge.humanAuthoredMerges, 2);
  assert.equal(humanOnly.autonomousMerge.laneEligibleAutonomousMergeShare, 0);
  assert.equal(humanOnly.autonomousMerge.autonomousMergeShare, 0);
});
