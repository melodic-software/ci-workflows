import assert from "node:assert/strict";
import { test } from "node:test";

import {
  allocateWipSlots,
  evaluateAutoMergeEligibility,
  evaluateConwipReplenishment,
  evaluateUnblockEligibility,
  planDossierPhases,
  Rejection,
  resolveGrant,
} from "../src/index.mjs";

const SHA_A = "a".repeat(40);
const LANE_ENABLE_VALUES = [
  "",
  "false",
  "0",
  "TRUE",
  "True",
  "yes",
  "1",
  "true",
] as const;

test("FSM invariant: FACTORY_LANES_ENABLED !== 'true' NEVER authorizes autonomous writes across all write slices", () => {
  let statesChecked = 0;

  for (const rawFlag of LANE_ENABLE_VALUES) {
    const enabled = rawFlag === "true";

    for (const hasTrigger of [false, true]) {
      const mergeDecision = evaluateAutoMergeEligibility({
        mergeEnabled: enabled,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha: SHA_A,
        pr: {
          id: "PR_kwDOExample123",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRepoFullName: "acme/repo",
          baseRepoFullName: "acme/repo",
          headRefOid: SHA_A,
          mergeStateStatus: "CLEAN",
          isInMergeQueue: hasTrigger,
          hasMergeQueue: false,
          autoMergeEnabled: hasTrigger,
          labels: [],
          labelsTruncated: false,
          unresolvedThreadCount: 0,
          reviewThreadsTruncated: false,
        },
      });

      const unblockDecision = evaluateUnblockEligibility({
        unblockEnabled: enabled,
        headSha: SHA_A,
        prState: "OPEN",
        isDraft: false,
        isCrossRepository: false,
        headRepoFullName: "acme/repo",
        baseRepoFullName: "acme/repo",
        labels: [],
        labelsTruncated: false,
        ciStatusFailed: hasTrigger,
        pipelineOutcome: hasTrigger ? "fail" : "pass",
        unresolvedThreadCount: hasTrigger ? 1 : 0,
      });

      const dossierPlan = planDossierPhases({
        commandLabel: hasTrigger ? "all" : "needs-exploration",
        enabled,
        dossierEnabled: enabled,
        issueNumber: 42,
      });

      const conwipPlan = evaluateConwipReplenishment({
        readyCount: hasTrigger ? 0 : 5,
        lowWater: 10,
        highWater: 25,
        enabled,
      });

      statesChecked += 4;

      if (rawFlag !== "true") {
        assert.equal(mergeDecision.status, "skipped");
        assert.equal(mergeDecision.mutation, null);
        assert.equal(mergeDecision.shouldEnable, false);
        assert.equal(mergeDecision.shouldEnqueue, false);
        assert.equal(mergeDecision.shouldMerge, false);
        assert.equal(mergeDecision.shouldDisable, false);
        assert.equal(mergeDecision.shouldDequeue, false);

        assert.equal(unblockDecision.status, "skipped");
        assert.equal(unblockDecision.eligible, false);
        assert.equal(unblockDecision.shouldEscalate, false);
        assert.equal(unblockDecision.marker, "");

        assert.equal(dossierPlan.enabled, false);
        assert.equal(dossierPlan.runExplore, false);
        assert.equal(dossierPlan.runResearch, false);
        assert.equal(dossierPlan.runPrototype, false);
        assert.equal(dossierPlan.runPrune, false);

        assert.equal(conwipPlan.shouldReplenish, false);
        assert.equal(conwipPlan.targetBatchSize, 0);
      }
    }
  }

  assert.equal(statesChecked, 64);
});

test("FSM invariant: resolveGrant enforces disabled-slot fail-closed and read-only write ceiling", () => {
  const effects = [
    "read",
    "mutate-issue",
    "mutate-branch",
    "publish-pr",
    "merge",
  ] as const;
  const writeScopes = [
    "contents",
    "pull-requests",
    "issues",
    "actions-variables",
  ] as const;
  let statesChecked = 0;

  for (const laneEnabled of [false, true]) {
    for (const stageEnabled of [false, true]) {
      for (const activityEnabled of [false, true]) {
        for (const effect of effects) {
          for (const scope of writeScopes) {
            const grant: Record<string, string> = {
              contents: "read",
              "pull-requests": "read",
              issues: "read",
            };
            grant[scope] = "write";
            const configJson = JSON.stringify({
              schemaVersion: 1,
              stages: {
                work: { enabled: stageEnabled },
              },
              lanes: {
                "factory-work": {
                  enabled: laneEnabled,
                  allowedEffects: ["read"],
                  activities: {
                    resolve: {
                      enabled: activityEnabled,
                      effect,
                      grant,
                    },
                  },
                },
              },
            });
            const files = { ".factory.json": configJson };
            statesChecked += 1;

            assert.throws(
              () =>
                resolveGrant(files, {
                  lane: "factory-work",
                  activity: "resolve",
                }),
              (error: unknown) => {
                assert.ok(error instanceof Rejection);
                if (!laneEnabled || !stageEnabled || !activityEnabled) {
                  assert.equal(error.code, "slot-disabled");
                } else {
                  assert.equal(error.code, "forbidden-by-lane");
                }
                return true;
              },
            );
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 160);
});

test("FSM invariant: allocateWipSlots exhaustive capacity ceiling, uniqueness, and bypass ordering proof", () => {
  const maxConcurrentValues = [1, 2, 4, 6];
  const activeCounts = [0, 1, 2, 4, 6];
  const candidateCounts = [0, 1, 3, 8];
  const blockedCounts = [0, 1, 2];
  let statesChecked = 0;

  for (const maxConcurrent of maxConcurrentValues) {
    for (const activeCount of activeCounts) {
      for (const candidateCount of candidateCounts) {
        for (const blockedCount of blockedCounts) {
          const activeWork = Array.from({ length: activeCount }, (_, idx) => ({
            issueNumber: 100 + idx,
            slotId: `slot-${idx + 1}`,
          }));
          const activeSet = new Set(activeWork.map((a) => a.issueNumber));
          const candidates = Array.from(
            { length: candidateCount },
            (_, idx) => ({
              number: idx === 0 && activeCount > 0 ? 100 : idx + 1,
              priority: (idx % 2 === 0 ? "high" : "low") as "high" | "low",
              labels: idx === candidateCount - 1 ? ["main-red"] : [],
              blockedByCount: idx < blockedCount ? 1 : 0,
            }),
          );

          const result = allocateWipSlots({
            candidates,
            activeWork,
            maxConcurrent,
          });
          statesChecked += 1;

          assert.equal(result.maxConcurrent, maxConcurrent);
          assert.ok(
            result.assignments.length <= result.availableSlots,
            "allocated count must never exceed available slots",
          );
          if (activeCount <= maxConcurrent) {
            assert.ok(
              activeCount + result.assignments.length <= maxConcurrent,
              "total WIP must never exceed maxConcurrent ceiling",
            );
          } else {
            assert.equal(result.assignments.length, 0);
            assert.equal(result.saturated, true);
          }

          const assignedSlots = new Set<string>();
          const assignedIssues = new Set<number>();
          let seenNonBypass = false;
          for (const assignment of result.assignments) {
            assert.equal(assignedSlots.has(assignment.slotId), false);
            assert.equal(assignedIssues.has(assignment.issueNumber), false);
            assert.equal(activeSet.has(assignment.issueNumber), false);
            assignedSlots.add(assignment.slotId);
            assignedIssues.add(assignment.issueNumber);

            const match = candidates.find(
              (c) => c.number === assignment.issueNumber,
            );
            if (match === undefined) {
              assert.fail(
                `assigned unknown candidate #${assignment.issueNumber}`,
              );
            }
            assert.equal(match.blockedByCount, 0);

            if (!assignment.bypassedConwip) {
              seenNonBypass = true;
            } else {
              assert.equal(
                seenNonBypass,
                false,
                "CONWIP bypass items must strictly precede non-bypass items",
              );
            }
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 240);
});

test("FSM invariant: claimedIssues prevents duplicate allocation without consuming autonomous WIP slots", () => {
  const maxConcurrentValues = [1, 2, 4];
  const activeCounts = [0, 1, 2, 4];
  const claimedCounts = [0, 2, 4, 6];
  let statesChecked = 0;

  for (const maxConcurrent of maxConcurrentValues) {
    for (const activeCount of activeCounts) {
      for (const claimedCount of claimedCounts) {
        const activeWork = Array.from({ length: activeCount }, (_, idx) => ({
          issueNumber: 100 + idx,
          slotId: `slot-${idx + 1}`,
        }));
        const claimedIssues = Array.from(
          { length: claimedCount },
          (_, idx) => 200 + idx,
        );
        const claimedSet = new Set([
          ...activeWork.map((a) => a.issueNumber),
          ...claimedIssues,
        ]);
        const candidates = [
          ...claimedIssues.slice(0, 2).map((num) => ({
            number: num,
            priority: "critical" as const,
            labels: ["main-red"],
            blockedByCount: 0,
          })),
          {
            number: 500,
            priority: "high" as const,
            labels: [],
            blockedByCount: 0,
          },
          {
            number: 501,
            priority: "low" as const,
            labels: [],
            blockedByCount: 0,
          },
        ];

        const result = allocateWipSlots({
          candidates,
          activeWork,
          claimedIssues,
          maxConcurrent,
        });
        statesChecked += 1;

        assert.equal(result.activeCount, activeCount);
        assert.equal(
          result.availableSlots,
          Math.max(0, maxConcurrent - activeCount),
        );
        assert.equal(result.saturated, activeCount >= maxConcurrent);
        for (const assignment of result.assignments) {
          assert.equal(claimedSet.has(assignment.issueNumber), false);
        }
        if (activeCount < maxConcurrent) {
          assert.ok(
            result.assignments.length >= 1,
            "unclaimed ready candidates must allocate even when claimedIssues >= maxConcurrent",
          );
        } else {
          assert.equal(result.assignments.length, 0);
        }
      }
    }
  }

  assert.equal(statesChecked, 48);
});
