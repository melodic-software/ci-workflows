import assert from "node:assert/strict";
import test from "node:test";

import {
  FOLLOW_UP_CONFIG,
  HASH_P1,
  HASH_P2,
  HASH_P2_MOD,
  makeState,
  PRIOR_HEAD_SHA,
} from "./incremental-review.fixture.ts";
import {
  formatCarriedForwardProvenance,
  planIncrementalCodeReview,
  type ReviewStatePayload,
} from "./index.ts";

test("planIncrementalCodeReview caches unchanged passing partitions and converges follow-up rounds", () => {
  const prior = makeState({
    round: 1,
    code_review: {
      verdict: "pass",
      provenance: "",
      findings_count: 1,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "pass",
          provenance: "",
          findings: [
            {
              severity: "warning",
              path: "packages/b.ts",
              line: 12,
              message: "Prefer explicit null check",
            },
          ],
        },
      ],
    },
  });

  const plan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: {
      enabled: true,
      partitionCache: true,
      carryForwardSecurityOnNonSensitiveDelta: true,
      allowTestOnlyDelta: false,
      followUpMode: "delta-focused",
      convergeAfterRound: 2,
    },
    priorState: prior,
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        contentHash: HASH_P1,
        files: ["packages/a.ts"],
      },
      {
        id: "02",
        partitionId: "partition-02",
        contentHash: HASH_P2_MOD,
        files: ["packages/b.ts"],
      },
    ],
  });

  assert.equal(plan.enabled, true);
  assert.equal(plan.round, 2);
  assert.equal(plan.effectiveFollowUpMode, "blocking-only");
  assert.equal(plan.allPartitionsCached, false);
  assert.deepEqual(plan.cachedPartitionIds, ["partition-01"]);
  assert.deepEqual(plan.activePartitionIds, ["partition-02"]);
  assert.equal(plan.partitions[1]?.priorFindings.length, 1);

  const allCached = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: {
      enabled: true,
      partitionCache: true,
      carryForwardSecurityOnNonSensitiveDelta: true,
      allowTestOnlyDelta: false,
      followUpMode: "delta-focused",
      convergeAfterRound: 3,
    },
    priorState: makeState({ round: 1 }),
    partitions: [
      {
        id: "01",
        partitionId: "partition-01",
        contentHash: HASH_P1,
        files: ["packages/a.ts"],
      },
    ],
  });
  assert.equal(allCached.allPartitionsCached, true);
  assert.equal(allCached.effectiveFollowUpMode, "delta-focused");
  assert.equal(allCached.carriedForwardProvenance, formatCarriedForwardProvenance(PRIOR_HEAD_SHA));
});

test("planIncrementalCodeReview needs an ancestor for a follow-up and whole coverage for cached passes", () => {
  const plan = (priorHeadIsAncestor: boolean, state: Partial<ReviewStatePayload> = {}) =>
    planIncrementalCodeReview({
      priorHeadIsAncestor,
      incremental: {
        enabled: true,
        partitionCache: true,
        carryForwardSecurityOnNonSensitiveDelta: true,
        allowTestOnlyDelta: false,
        followUpMode: "delta-focused",
        convergeAfterRound: 2,
      },
      priorState: makeState(state),
      partitions: [
        {
          id: "01",
          partitionId: "partition-01",
          contentHash: HASH_P1,
          files: ["packages/a.ts"],
        },
      ],
    });
  assert.deepEqual(plan(true).cachedPartitionIds, ["partition-01"]);
  const diverged = plan(false);
  assert.equal(diverged.enabled, false);
  assert.equal(diverged.round, 1);
  assert.equal(diverged.effectiveFollowUpMode, "full");
  assert.deepEqual(diverged.activePartitionIds, ["partition-01"]);
  const gaps: Partial<ReviewStatePayload>[] = [
    { coverage_complete: false },
    { unseen_files: [{ filename: "x", reason: "cut" }] },
  ];
  for (const incomplete of gaps) {
    assert.deepEqual(plan(true, incomplete).cachedPartitionIds, []);
  }
});

test("planIncrementalCodeReview starts over when the code review before it did not pass for every part", () => {
  const passed = makeState().code_review;
  for (const codeReview of [
    { ...passed, verdict: "skip" },
    { ...passed, partitions: [] },
    {
      ...passed,
      partitions: passed.partitions.map((part, index) =>
        index === 0 ? part : { ...part, verdict: "skip" },
      ),
    },
  ]) {
    const plan = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental: {
        enabled: true,
        partitionCache: true,
        carryForwardSecurityOnNonSensitiveDelta: true,
        allowTestOnlyDelta: false,
        followUpMode: "delta-focused",
        convergeAfterRound: 2,
      },
      priorState: makeState({ round: 3, code_review: codeReview }),
      partitions: [
        {
          id: "01",
          partitionId: "partition-01",
          contentHash: HASH_P1,
          files: ["packages/a.ts"],
        },
      ],
    });
    assert.equal(plan.enabled, false);
    assert.equal(plan.round, 1);
    assert.deepEqual(plan.cachedPartitionIds, []);
  }
});

test("planIncrementalCodeReview reuses passing partitions and prior findings of changes-requested, escalate and hold reviews", () => {
  for (const nonPassVerdict of ["changes-requested", "escalate", "hold"] as const) {
    const nonPassState = makeState({
      round: 1,
      code_review: {
        verdict: nonPassVerdict,
        provenance: "",
        findings_count: 1,
        partitions: [
          {
            partition_id: "partition-01",
            content_hash: HASH_P1,
            files: ["packages/a.ts"],
            verdict: "pass",
            provenance: "primary",
            findings: [],
          },
          {
            partition_id: "partition-02",
            content_hash: HASH_P2,
            files: ["packages/b.ts"],
            verdict: nonPassVerdict,
            provenance: "primary",
            findings: [
              {
                severity: "error",
                path: "packages/b.ts",
                line: 20,
                message: "Unhandled rejection",
              },
            ],
          },
        ],
      },
    });

    const plan = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental: FOLLOW_UP_CONFIG,
      priorState: nonPassState,
      partitions: [
        { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
        {
          id: "02",
          partitionId: "partition-02",
          contentHash: HASH_P2_MOD,
          files: ["packages/b.ts"],
        },
      ],
    });
    assert.equal(plan.enabled, true, `${nonPassVerdict} should enable follow-up`);
    assert.equal(plan.round, 2);
    assert.equal(plan.allPartitionsCached, false);
    assert.deepEqual(plan.cachedPartitionIds, ["partition-01"]);
    assert.deepEqual(plan.activePartitionIds, ["partition-02"]);
    assert.equal(plan.partitions[1]?.priorFindings.length, 1);

    const uneditedNonPass = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental: FOLLOW_UP_CONFIG,
      priorState: nonPassState,
      partitions: [
        { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
        { id: "02", partitionId: "partition-02", contentHash: HASH_P2, files: ["packages/b.ts"] },
      ],
    });
    assert.deepEqual(uneditedNonPass.cachedPartitionIds, ["partition-01"]);
    assert.deepEqual(uneditedNonPass.activePartitionIds, ["partition-02"]);
    assert.equal(uneditedNonPass.allPartitionsCached, false);
  }
});

test("planIncrementalCodeReview starts over after a failed review with invalid output", () => {
  const invalidOutputState = makeState({
    round: 1,
    code_review: {
      verdict: "fail",
      provenance: "",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "fail",
          provenance: "primary",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "pass",
          provenance: "primary",
          findings: [],
        },
      ],
    },
  });
  const resetAfterInvalid = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    priorState: invalidOutputState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      { id: "02", partitionId: "partition-02", contentHash: HASH_P2_MOD, files: ["packages/b.ts"] },
    ],
  });
  assert.equal(resetAfterInvalid.enabled, false);
  assert.equal(resetAfterInvalid.round, 1);
  assert.deepEqual(resetAfterInvalid.cachedPartitionIds, []);
});

test("planIncrementalCodeReview starts over after a failed security review only when none will run again", () => {
  const codePassSecurityFail = makeState({
    round: 1,
    security_review: {
      verdict: "fail",
      provenance: "",
      findings_count: 1,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "fail",
          provenance: "primary",
          findings: [{ severity: "error", path: "packages/a.ts", line: 1, message: "Auth bypass" }],
        },
      ],
    },
  });
  const disabledSecPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    securityReviewWillRun: false,
    priorState: codePassSecurityFail,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(disabledSecPlan.enabled, false);
  assert.equal(disabledSecPlan.round, 1);
  assert.deepEqual(disabledSecPlan.cachedPartitionIds, []);

  const enabledSecPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    securityReviewWillRun: true,
    priorState: codePassSecurityFail,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(enabledSecPlan.enabled, true);
  assert.deepEqual(enabledSecPlan.cachedPartitionIds, ["partition-01"]);
});

test("planIncrementalCodeReview follows up when the code review before it already covered security", () => {
  const consecutiveDisabledSecState = makeState({
    round: 1,
    security_reviewed_separately: false,
    security_review: {
      verdict: "skip",
      provenance: "",
      findings_count: 0,
      partitions: [],
    },
  });
  const consecutiveDisabledPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    securityReviewWillRun: false,
    priorState: consecutiveDisabledSecState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(consecutiveDisabledPlan.enabled, true);
  assert.equal(consecutiveDisabledPlan.round, 2);
  assert.deepEqual(consecutiveDisabledPlan.cachedPartitionIds, ["partition-01"]);
});

test("planIncrementalCodeReview never carries a non-pass review forward as all cached", () => {
  const stageLevelFail = makeState({
    code_review: { ...makeState().code_review, verdict: "changes-requested" },
  });
  const neverAllCached = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    priorState: stageLevelFail,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(neverAllCached.allPartitionsCached, false);
  assert.deepEqual(neverAllCached.cachedPartitionIds, []);
  assert.deepEqual(neverAllCached.activePartitionIds, ["partition-01"]);
});

test("planIncrementalCodeReview starts over when the prior finding count is unknown", () => {
  const unknownCodeCountState = makeState({
    code_review: {
      ...makeState().code_review,
      verdict: "pass",
      provenance: "codex-fallback",
      findings_count: null,
    },
  });
  const unknownCodePlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    priorState: unknownCodeCountState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
    ],
  });
  assert.equal(unknownCodePlan.enabled, false);
  assert.equal(unknownCodePlan.round, 1);
});

test("planIncrementalCodeReview starts over after an escalation without findings", () => {
  const escalateEmptyFindingsState = makeState({
    code_review: {
      verdict: "escalate",
      provenance: "primary",
      findings_count: 0,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "primary",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "escalate",
          provenance: "primary",
          findings: [],
        },
      ],
    },
  });
  const escalateEmptyPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    priorState: escalateEmptyFindingsState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      { id: "02", partitionId: "partition-02", contentHash: HASH_P2_MOD, files: ["packages/b.ts"] },
    ],
  });
  assert.equal(escalateEmptyPlan.enabled, false);
  assert.equal(escalateEmptyPlan.round, 1);
  assert.deepEqual(escalateEmptyPlan.cachedPartitionIds, []);
});

test("planIncrementalCodeReview starts over when a prior finding is in no partition", () => {
  const outOfPartitionFindingState = makeState({
    code_review: {
      verdict: "changes-requested",
      provenance: "primary",
      findings_count: 1,
      partitions: [
        {
          partition_id: "partition-01",
          content_hash: HASH_P1,
          files: ["packages/a.ts"],
          verdict: "pass",
          provenance: "primary",
          findings: [],
        },
        {
          partition_id: "partition-02",
          content_hash: HASH_P2,
          files: ["packages/b.ts"],
          verdict: "changes-requested",
          provenance: "primary",
          findings: [
            {
              severity: "error",
              path: "packages/outside-or-cached.ts",
              line: 5,
              message: "Unmatched blocker",
            },
          ],
        },
      ],
    },
  });
  const unmatchedBlockerPlan = planIncrementalCodeReview({
    priorHeadIsAncestor: true,
    incremental: FOLLOW_UP_CONFIG,
    priorState: outOfPartitionFindingState,
    partitions: [
      { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      { id: "02", partitionId: "partition-02", contentHash: HASH_P2_MOD, files: ["packages/b.ts"] },
    ],
  });
  assert.equal(unmatchedBlockerPlan.enabled, false);
  assert.equal(unmatchedBlockerPlan.round, 1);
  assert.deepEqual(unmatchedBlockerPlan.cachedPartitionIds, []);
});

test("planIncrementalCodeReview reuses nothing for a Dependabot tier", () => {
  for (const tier of [
    "review",
    "review-required",
    "manual-review",
    "auto",
    "auto-merge-candidate",
  ]) {
    const depPlan = planIncrementalCodeReview({
      priorHeadIsAncestor: true,
      incremental: FOLLOW_UP_CONFIG,
      dependabotTier: tier,
      priorState: makeState(),
      partitions: [
        { id: "01", partitionId: "partition-01", contentHash: HASH_P1, files: ["packages/a.ts"] },
      ],
    });
    assert.equal(
      depPlan.enabled,
      false,
      `Dependabot tier '${tier}' must disable code carry-forward`,
    );
    assert.deepEqual(depPlan.cachedPartitionIds, []);
  }
});
