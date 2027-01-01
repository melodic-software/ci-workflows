import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { asWorkItemId } from "#shared/kernel/index.ts";
import { renderPrBriefing } from "#shared/presentation/index.ts";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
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
      { workItemId: asWorkItemId("11"), state: "open", labels: [" Ready "] },
      {
        workItemId: asWorkItemId("12"),
        state: "open",
        labels: ["ready", "URGENT"],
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

test("an item is claimed by an open PR that closes it in this repository", () => {
  const { decisions } = evaluateWorkAdmission({
    policy: { ...policy, lowWater: 9, highWater: 9 },
    repository: "example/app",
    candidates: ["21", "22", "23", "24", "25"].map((id) => ({
      workItemId: asWorkItemId(id),
      state: "open",
      ready: true,
    })),
    openPullRequests: [
      { headRef: "fix/a", body: "Closes #21\nFixes Example/App#22" },
      { headRef: "fix/b", body: "Closes example/other#23" },
      { headRef: "dependabot/npm/ajv-8", body: "Fixes #24" },
      { headRef: "deps/ajv-8", authorLogin: "renovate[bot]", body: "Fixes #25" },
    ],
  });
  assert.deepEqual(
    decisions.map((d) => [d.workItemId, d.reasonCode]),
    [
      ["21", "active-open-pr"],
      ["22", "active-open-pr"],
      ["23", "admitted-conwip-slot"],
      ["24", "admitted-conwip-slot"],
      ["25", "admitted-conwip-slot"],
    ],
  );
});

test("an item that a pull request only names in its summary stays free for work", () => {
  const body = renderPrBriefing(
    { summaryLines: ["Fixes #21"], verificationLines: [], closingRefs: ["#22"] },
    TEXT_RULES,
  );
  const { decisions } = evaluateWorkAdmission({
    policy: { ...policy, lowWater: 9, highWater: 9 },
    candidates: ["21", "22"].map((id) => ({
      workItemId: asWorkItemId(id),
      state: "open",
      ready: true,
    })),
    openPullRequests: [{ headRef: "fix/a", body }],
  });
  assert.deepEqual(
    new Map(decisions.map((d) => [d.workItemId, d.reasonCode])),
    new Map([
      ["21", "admitted-conwip-slot"],
      ["22", "active-open-pr"],
    ]),
  );
});
