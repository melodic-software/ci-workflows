import assert from "node:assert/strict";
import { test } from "node:test";

import { allocateWipSlots } from "./index.mjs";

test("allocateWipSlots assigns dynamic slots honoring human/main-red/changelog bypass, priority, and blocked counts", () => {
  const allocation = allocateWipSlots({
    maxConcurrent: 4,
    activeWork: [{ issueNumber: 50, slotId: "slot-1" }],
    conwip: { lowWater: 10, highWater: 25, bypassLabels: ["main-red"] },
    candidates: [
      { number: 50, priority: "critical", labels: ["main-red"] },
      { number: 12, priority: "low", labels: ["main-red"] },
      { number: 14, priority: "low", labels: [], isHumanAuthored: true },
      { number: 15, priority: "high", labels: [], blockedByCount: 1 },
      { number: 20, priority: "high", labels: [] },
      { number: 18, priority: "medium", labels: [] },
    ],
  });
  assert.equal(allocation.availableSlots, 3);
  assert.equal(allocation.saturated, false);
  assert.equal(allocation.conwipState, "below-low");
  assert.deepEqual(
    allocation.assignments.map((a) => [
      a.slotId,
      a.issueNumber,
      a.bypassedConwip,
    ]),
    [
      ["slot-2", 12, true],
      ["slot-3", 14, true],
      ["slot-4", 20, false],
    ],
  );
});
