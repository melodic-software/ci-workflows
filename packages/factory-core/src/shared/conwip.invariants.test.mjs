import assert from "node:assert/strict";
import { test } from "node:test";

import {
  evaluateConwipReplenishment,
  isConwipBypassEligible,
} from "./conwip.ts";

const VALID_BANDS = new Set(["below-low", "in-band", "above-high"]);

test("FSM invariant: evaluateConwipReplenishment exhaustive 1,280-state capacity ceiling and kill-switch proof", () => {
  const lowWaters = [0, 1, 5, 10];
  const highWaters = [0, 5, 10, 25];
  const readyCounts = [-2, 0, 1, 5, 9, 10, 15, 25, 26, 40];
  /** @type {readonly (readonly import("./policy-types.ts").ConwipBypassItem[])[]} */
  const bypassBatches = [
    [],
    [{ number: 1, labels: ["agent-ready"] }],
    [
      { number: 1, labels: ["agent-ready"] },
      { number: 2, labels: [], isHumanAuthored: true },
      { number: 3, labels: ["main-red"] },
    ],
    [
      { number: 4, labels: ["changelog"] },
      { number: 5, labels: [], isMainRed: true },
      { number: 6, labels: [], isChangelog: true },
      { number: 7, labels: ["priority: low"] },
    ],
  ];
  let statesChecked = 0;

  for (const enabled of [false, true]) {
    for (const lowWater of lowWaters) {
      for (const highWater of highWaters) {
        for (const readyCount of readyCounts) {
          for (const pendingBypassCandidates of bypassBatches) {
            const plan = evaluateConwipReplenishment({
              readyCount,
              lowWater,
              highWater,
              enabled,
              pendingBypassCandidates,
            });
            statesChecked += 1;

            assert.equal(VALID_BANDS.has(plan.state), true);
            assert.ok(plan.readyCount >= 0);
            assert.ok(plan.lowWater >= 0);
            assert.ok(plan.highWater >= plan.lowWater);

            if (plan.readyCount < plan.lowWater) {
              assert.equal(plan.state, "below-low");
            } else if (plan.readyCount > plan.highWater) {
              assert.equal(plan.state, "above-high");
            } else {
              assert.equal(plan.state, "in-band");
            }

            if (!enabled) {
              assert.equal(plan.shouldReplenish, false);
              assert.equal(plan.targetBatchSize, 0);
              assert.equal(plan.gatedReason, "conwip-disabled-until-t25-gate");
            } else if (plan.state === "below-low") {
              assert.equal(plan.shouldReplenish, true);
              assert.equal(
                plan.readyCount + plan.targetBatchSize,
                plan.highWater,
              );
              assert.ok(
                plan.readyCount + plan.targetBatchSize <= plan.highWater,
              );
              assert.equal(plan.gatedReason, null);
            } else {
              assert.equal(plan.shouldReplenish, false);
              assert.equal(plan.targetBatchSize, 0);
              assert.equal(plan.gatedReason, null);
            }

            const expectedBypass = pendingBypassCandidates
              .filter((item) => isConwipBypassEligible(item))
              .map((item) => item.number);
            assert.deepEqual(plan.bypassAdmittedNumbers, expectedBypass);
          }
        }
      }
    }
  }

  assert.equal(statesChecked, 1280);
});

test("FSM invariant: closed-loop CONWIP replenishment trajectory never exceeds high-water ceiling", () => {
  const lowWater = 4;
  const highWater = 10;
  let transitionsChecked = 0;

  for (const initialReady of [0, 1, 3, 4, 7, 10, 12]) {
    for (const enabled of [false, true]) {
      let readyCount = initialReady;
      const events = [
        "replenish",
        "drain-3",
        "replenish",
        "drain-5",
        "replenish",
      ];
      for (const event of events) {
        if (event.startsWith("drain-")) {
          const delta = Number.parseInt(event.slice("drain-".length), 10);
          readyCount = Math.max(0, readyCount - delta);
          continue;
        }
        const before = readyCount;
        const plan = evaluateConwipReplenishment({
          readyCount,
          lowWater,
          highWater,
          enabled,
        });
        transitionsChecked += 1;
        if (!enabled) {
          assert.equal(plan.shouldReplenish, false);
          assert.equal(plan.targetBatchSize, 0);
        } else if (plan.shouldReplenish) {
          readyCount += plan.targetBatchSize;
          assert.ok(
            readyCount <= highWater,
            `replenishment from ${before} overshot ceiling ${highWater}: got ${readyCount}`,
          );
          assert.equal(readyCount, highWater);
        } else {
          assert.equal(plan.targetBatchSize, 0);
          assert.equal(readyCount, before);
        }
      }
    }
  }

  assert.equal(transitionsChecked, 42);
});
