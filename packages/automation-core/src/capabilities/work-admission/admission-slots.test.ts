import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { asWorkItemId } from "#shared/kernel/index.ts";
import { evaluateWorkAdmission } from "./index.ts";

const policy = {
  ...DEFAULT_AUTOMATION_CONFIG.workAdmission,
  enabled: true,
  lowWater: 1,
  highWater: 2,
  bypassTags: ["urgent"],
};

function decisionsFor(occupied: number) {
  return evaluateWorkAdmission({
    policy,
    candidates: [
      {
        workItemId: asWorkItemId("11"),
        state: "open",
        labels: [" Agent-Ready "],
      },
      {
        workItemId: asWorkItemId("12"),
        state: "open",
        labels: ["agent-ready", "URGENT"],
        priority: "low",
      },
      { workItemId: asWorkItemId("13"), state: "open", labels: ["other"] },
    ],
    activeWork: Array.from({ length: occupied }, (_, i) => ({
      workItemId: asWorkItemId(String(100 + i)),
      slotId: `slot-${i + 1}`,
    })),
  }).decisions.map((d) => JSON.stringify(d));
}

const notReady =
  '{"workItemId":"13","state":"not-ready","reasonCode":"missing-ready-status","urgentBypass":false,"priority":"none"}';

test("one urgent item uses the bypass slot at the ceiling and the next item is deferred", () => {
  assert.deepEqual(decisionsFor(2), [
    notReady,
    '{"workItemId":"12","state":"admitted","reasonCode":"admitted-urgent-bypass","slotId":"slot-3","urgentBypass":true,"priority":"low"}',
    '{"workItemId":"11","state":"deferred-conwip","reasonCode":"conwip-ceiling-reached","urgentBypass":false,"priority":"none"}',
  ]);
});

test("items fill standard slots below the low-water mark", () => {
  assert.deepEqual(decisionsFor(0), [
    notReady,
    '{"workItemId":"12","state":"admitted","reasonCode":"admitted-conwip-slot","slotId":"slot-1","urgentBypass":true,"priority":"low"}',
    '{"workItemId":"11","state":"admitted","reasonCode":"admitted-conwip-slot","slotId":"slot-2","urgentBypass":false,"priority":"none"}',
  ]);
});
