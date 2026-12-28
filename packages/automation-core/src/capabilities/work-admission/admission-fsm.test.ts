import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { asWorkItemId } from "#shared/kernel/index.ts";

import {
  ADMISSION_REASON_CODES,
  type AdmissionCandidateInput,
  evaluateWorkAdmission,
  WORK_ADMISSION_STATES,
} from "./index.ts";

test("evaluateWorkAdmission FSM enforces dependency ordering, holds, single-owner claims, CONWIP ceiling, urgent bypass, and idempotency", () => {
  const policy = {
    ...DEFAULT_AUTOMATION_CONFIG.workAdmission,
    enabled: true,
    lowWater: 1,
    highWater: 3,
    bypassTags: ["urgent-hotfix"],
  };

  const candidates: AdmissionCandidateInput[] = [
    {
      workItemId: asWorkItemId("101"),
      state: "open",
      priority: "low",
      workStatus: "ready",
    },
    {
      workItemId: asWorkItemId("102"),
      state: "open",
      priority: "critical",
      workStatus: "ready",
      blockedByIds: [asWorkItemId("101")],
    },
    {
      workItemId: asWorkItemId("103"),
      state: "open",
      priority: "high",
      labels: ["needs-human"],
      workStatus: "ready",
    },
    {
      workItemId: asWorkItemId("107"),
      state: "open",
      priority: "high",
      labels: ["session-owned"],
      workStatus: "ready",
    },
    {
      workItemId: asWorkItemId("104"),
      state: "open",
      priority: "high",
      workStatus: "ready",
    },
    {
      workItemId: asWorkItemId("105"),
      state: "open",
      priority: "medium",
      workStatus: "ready",
      cooldownUntilIso: "2026-12-15T00:00:00Z",
    },
    {
      workItemId: asWorkItemId("106"),
      state: "open",
      priority: "medium",
      workStatus: "ready",
    },
  ];

  const first = evaluateWorkAdmission({
    policy,
    candidates,
    openPullRequests: [{ prNumber: 55, body: "Closes #99", headRef: "automation/slot-1" }],
    nowIso: "2026-12-13T12:00:00Z",
  });

  assert.equal(first.band, "below-low");
  assert.deepEqual(first.admittedWorkItemIds, [asWorkItemId("104"), asWorkItemId("106")]);
  assert.deepEqual(
    first.admitted.map((d) => d.slotId),
    ["slot-2", "slot-3"],
  );
  const byId = new Map(first.decisions.map((d) => [d.workItemId, d]));
  assert.equal(byId.get(asWorkItemId("102"))?.state, "blocked-dependency");
  assert.equal(byId.get(asWorkItemId("103"))?.state, "skipped-hold");
  assert.equal(byId.get(asWorkItemId("107"))?.state, "skipped-hold");
  assert.equal(byId.get(asWorkItemId("105"))?.reasonCode, "active-cooldown");
  assert.equal(byId.get(asWorkItemId("101"))?.reasonCode, "conwip-ceiling-reached");

  const rerun = evaluateWorkAdmission({
    policy,
    candidates,
    openPullRequests: [{ prNumber: 55, body: "Closes #99", headRef: "automation/slot-1" }],
    activeWork: first.admitted.map((d) => ({
      workItemId: d.workItemId,
      slotId: d.slotId,
    })),
    nowIso: "2026-12-13T12:00:00Z",
  });
  const rerunById = new Map(rerun.decisions.map((d) => [d.workItemId, d]));
  assert.deepEqual(rerun.admittedWorkItemIds, []);
  assert.equal(rerunById.get(asWorkItemId("104"))?.state, "claimed-active");
  assert.equal(rerunById.get(asWorkItemId("106"))?.state, "claimed-active");
  assert.equal(rerunById.get(asWorkItemId("101"))?.state, "deferred-conwip");

  const withBypass = evaluateWorkAdmission({
    policy,
    candidates: [
      ...candidates,
      {
        workItemId: asWorkItemId("107"),
        state: "open",
        priority: "critical",
        labels: ["urgent-hotfix"],
        workStatus: "ready",
      },
    ],
    openPullRequests: [
      { prNumber: 55, body: "Closes #99", headRef: "automation/slot-1" },
      { prNumber: 56, body: "Closes #104", headRef: "automation/slot-2" },
      { prNumber: 57, body: "Closes #106", headRef: "automation/slot-3" },
    ],
  });
  assert.deepEqual(withBypass.admittedWorkItemIds, [asWorkItemId("107")]);
  assert.equal(withBypass.admitted[0]?.reasonCode, "admitted-urgent-bypass");
});

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomCandidates(rand: () => number): AdmissionCandidateInput[] {
  const priorities = ["critical", "high", "medium", "low", "none"] as const;

  const count = 1 + Math.floor(rand() * 12);
  const candidates: AdmissionCandidateInput[] = [];
  for (let i = 0; i < count; i += 1) {
    const labels: string[] = [];
    if (rand() < 0.15) labels.push("urgent");
    if (rand() < 0.12) labels.push("needs-human");
    candidates.push({
      workItemId: asWorkItemId(String(i + 1)),
      state: rand() < 0.9 ? "open" : "closed",
      priority: priorities[Math.floor(rand() * priorities.length)],
      labels,
      ready: rand() < 0.85,
      blockedByCount: rand() < 0.2 ? 1 : 0,
      alreadyClaimed: rand() < 0.1,
    });
  }

  return candidates;
}

test("evaluateWorkAdmission satisfies property-based FSM invariants across 200 randomized queues", () => {
  const rand = createPrng(20261213);
  const validStates = new Set<string>(WORK_ADMISSION_STATES);
  const validReasons = new Set<string>(ADMISSION_REASON_CODES);
  for (let trial = 0; trial < 200; trial += 1) {
    const highWater = 1 + Math.floor(rand() * 5);
    const lowWater = Math.floor(rand() * (highWater + 1));
    const policy = {
      enabled: rand() > 0.08,
      lowWater,
      highWater,
      bypassTags: ["urgent"],
      scopeMemoryPaths: [] as const,
    };

    const candidates = randomCandidates(rand);

    const openPrCount = Math.floor(rand() * (highWater + 2));
    const openPullRequests = Array.from({ length: openPrCount }, (_, idx) => ({
      prNumber: 200 + idx,
      body: `Closes #${1000 + idx}`,
      headRef: `automation/slot-${idx + 1}`,
    }));

    const result = evaluateWorkAdmission({
      policy,
      candidates,
      openPullRequests,
    });

    const reversed = evaluateWorkAdmission({
      policy,
      candidates: [...candidates].reverse(),
      openPullRequests,
    });
    assert.deepEqual(result.admittedWorkItemIds, reversed.admittedWorkItemIds);

    assert.equal(result.decisions.length, candidates.length);
    for (const decision of result.decisions) {
      assert.ok(validStates.has(decision.state));
      assert.ok(validReasons.has(decision.reasonCode));
    }

    const admittedSet = new Set(result.admittedWorkItemIds);
    assert.equal(admittedSet.size, result.admittedWorkItemIds.length);
    const byId = new Map(candidates.map((c) => [c.workItemId, c]));
    for (const adm of result.admitted) {
      const src = byId.get(adm.workItemId);
      assert.ok(src);
      assert.equal(src.state, "open");
      assert.equal(src.blockedByCount ?? 0, 0);
      assert.ok(!(src.labels ?? []).includes("needs-human"));
      assert.ok(!src.alreadyClaimed);
    }

    assert.ok(
      result.occupiedCount + result.admitted.length <= result.effectiveHighWater + 1,
      `trial ${trial} exceeded CONWIP bypass cap`,
    );

    const rerun = evaluateWorkAdmission({
      policy,
      candidates,
      openPullRequests,
      activeWork: result.admitted.map((d) => ({
        workItemId: d.workItemId,
        slotId: d.slotId,
      })),
    });
    for (const id of result.admittedWorkItemIds) {
      assert.ok(!rerun.admittedWorkItemIds.includes(id));
    }
  }
});
