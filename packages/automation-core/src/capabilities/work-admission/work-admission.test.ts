import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { asWorkItemId } from "#shared/kernel/index.ts";
import { parseScopeKnowledgeBase } from "#shared/runtime/index.ts";

import {
  ADMISSION_REASON_CODES,
  type AdmissionCandidateInput,
  aggregateBufferedFindings,
  evaluateConwipReplenishment,
  evaluateWorkAdmission,
  evaluateWorkEligibility,
  WORK_ADMISSION_STATES,
} from "./index.ts";

test("conwip replenishment triggers at lowWater and honors highWater cap", () => {
  const decision = evaluateConwipReplenishment({
    openWorkPullRequests: 1,
    readyWorkItemsCount: 5,
    policy: DEFAULT_AUTOMATION_CONFIG.workAdmission,
  });
  assert.equal(decision.shouldReplenish, true);
  assert.equal(decision.targetSlotsToFill, 2);

  const full = evaluateConwipReplenishment({
    openWorkPullRequests: 3,
    readyWorkItemsCount: 5,
    policy: DEFAULT_AUTOMATION_CONFIG.workAdmission,
  });
  assert.equal(full.shouldReplenish, false);
});

test("aggregateBufferedFindings deduplicates and filters out-of-scope matches", () => {
  const kb = parseScopeKnowledgeBase("## Legacy Shim\nIgnore `packages/legacy-shim/**`.");
  const result = aggregateBufferedFindings(
    [
      {
        title: "Unused export",
        summary: "Unused symbol",
        severity: "low",
        path: "packages/automation-core/src/a.ts",
        sourceCapability: "code-tidying",
      },
      {
        title: "Unused export",
        summary: "Unused symbol",
        severity: "low",
        path: "packages/automation-core/src/a.ts",
        sourceCapability: "code-tidying",
      },
      {
        title: "Legacy module warning",
        summary: "Inside deprecated shim package",
        severity: "medium",
        path: "packages/legacy-shim/src/index.mjs",
        sourceCapability: "architecture-scanning",
      },
    ],
    kb,
  );
  assert.equal(result.admittedFindings.length, 1);
  assert.equal(result.admittedFindings[0]?.occurrenceCount, 2);
  assert.equal(result.deduplicatedCount, 1);
  assert.equal(result.deferredOutOfScopeCount, 1);
});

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

test("evaluateWorkAdmission satisfies property-based FSM invariants across 200 randomized queues", () => {
  const rand = createPrng(20261213);
  const validStates = new Set<string>(WORK_ADMISSION_STATES);
  const validReasons = new Set<string>(ADMISSION_REASON_CODES);
  const priorities = ["critical", "high", "medium", "low", "none"] as const;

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

test("evaluateWorkEligibility enforces statusField, blockedBy, leaf-only sub-issues, size cap, and failure breakers", () => {
  const policy = {
    ...DEFAULT_AUTOMATION_CONFIG.workAdmission,
    enabled: true,
    statusField: "Queue status",
  };
  const openIds = new Set([asWorkItemId("50"), asWorkItemId("51")]);

  const notReady = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("10"),
      state: "open",
      workStatus: "ready",
      labels: ["agent-ready"],
    },
    { policy },
  );
  assert.equal(notReady.eligible, false);
  assert.equal(notReady.reasonCode, "missing-ready-status");
  assert.match(notReady.reason, /Queue status/u);

  const parentIssue = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("11"),
      state: "open",
      workStatus: "agent-ready",
      subIssuesSummary: { total: 3, completed: 2 },
    },
    { policy },
  );
  assert.equal(parentIssue.eligible, false);
  assert.equal(parentIssue.reasonCode, "parent-has-open-sub-issues");

  const completedParent = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("12"),
      state: "open",
      workStatus: "agent-ready",
      subIssuesSummary: { total: 2, completed: 2 },
    },
    { policy },
  );
  assert.equal(completedParent.eligible, true);

  const largeIssue = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("13"),
      state: "open",
      workStatus: "agent-ready",
      size: "large",
    },
    { policy },
  );
  assert.equal(largeIssue.eligible, false);
  assert.equal(largeIssue.reasonCode, "size-exceeds-cap");

  const blockedByBody = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("14"),
      state: "open",
      workStatus: "agent-ready",
      body: "Depends on #50",
    },
    { policy, openIds },
  );
  assert.equal(blockedByBody.eligible, false);
  assert.equal(blockedByBody.reasonCode, "blocked-by-dependency");

  const blockedByLabel = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("15"),
      state: "open",
      workStatus: "agent-ready",
      labels: ["status:blocked"],
    },
    { policy },
  );
  assert.equal(blockedByLabel.eligible, false);
  assert.equal(blockedByLabel.reasonCode, "blocked-by-dependency");

  const circuitBreaker = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("16"),
      state: "open",
      workStatus: "agent-ready",
      latestFailure: { failureClass: "max-turns", attempt: 1 },
    },
    { policy },
  );
  assert.equal(circuitBreaker.eligible, false);
  assert.equal(circuitBreaker.reasonCode, "failure-circuit-breaker");

  const manualOverrideCases = [
    {
      name: "size-large",
      fields: { size: "large" as const },
      expectedCode: "size-exceeds-cap" as const,
    },
    {
      name: "parent-has-open-sub-issues",
      fields: { openSubIssuesCount: 2 },
      expectedCode: "parent-has-open-sub-issues" as const,
    },
    {
      name: "blockedByCount",
      fields: { blockedByCount: 1 },
      expectedCode: "blocked-by-dependency" as const,
    },
  ];
  for (const tc of manualOverrideCases) {
    const autoDecision = evaluateWorkEligibility(
      {
        workItemId: asWorkItemId("20"),
        state: "open",
        workStatus: "agent-ready",
        ...tc.fields,
      },
      { policy },
    );
    assert.equal(autoDecision.eligible, false, `auto ${tc.name}`);
    assert.equal(autoDecision.reasonCode, tc.expectedCode, `auto ${tc.name}`);

    const manualDecision = evaluateWorkEligibility(
      {
        workItemId: asWorkItemId("20"),
        state: "open",
        workStatus: "agent-ready",
        explicitManualDispatch: true,
        ...tc.fields,
      },
      { policy },
    );
    assert.equal(manualDecision.eligible, true, `manual ${tc.name}`);
    assert.equal(manualDecision.reasonCode, "admitted-explicit-dispatch", `manual ${tc.name}`);
  }
});

test("evaluateWorkAdmission 2-stage funnel admits unblocked ready leaf while holding parent, blockedBy leaf, and counting agent-ready occupancy", () => {
  const policy = {
    ...DEFAULT_AUTOMATION_CONFIG.workAdmission,
    enabled: true,
    lowWater: 1,
    highWater: 2,
    bypassTags: [],
  };

  const canary = evaluateWorkAdmission({
    policy,
    candidates: [
      {
        workItemId: asWorkItemId("606"),
        state: "open",
        priority: "high",
        workStatus: "ready",
        subIssuesSummary: { total: 2, completed: 0 },
      },
      {
        workItemId: asWorkItemId("607"),
        state: "open",
        priority: "medium",
        workStatus: "ready",
      },
      {
        workItemId: asWorkItemId("608"),
        state: "open",
        priority: "high",
        workStatus: "ready",
        blockedByIds: [asWorkItemId("607")],
      },
    ],
  });
  assert.deepEqual(canary.admittedWorkItemIds, [asWorkItemId("607")]);
  const canaryById = new Map(canary.decisions.map((d) => [d.workItemId, d]));
  assert.equal(canaryById.get(asWorkItemId("606"))?.reasonCode, "parent-has-open-sub-issues");
  assert.equal(canaryById.get(asWorkItemId("608"))?.reasonCode, "blocked-by-dependency");

  const withQueuedAgentReady = evaluateWorkAdmission({
    policy,
    candidates: [
      {
        workItemId: asWorkItemId("601"),
        state: "open",
        workStatus: "agent-ready",
      },
      {
        workItemId: asWorkItemId("602"),
        state: "open",
        workStatus: "in-progress",
      },
      {
        workItemId: asWorkItemId("607"),
        state: "open",
        priority: "high",
        workStatus: "ready",
      },
    ],
  });
  assert.equal(withQueuedAgentReady.occupiedCount, 2);
  assert.equal(withQueuedAgentReady.band, "above-high");
  assert.deepEqual(withQueuedAgentReady.admittedWorkItemIds, []);
  const queuedById = new Map(withQueuedAgentReady.decisions.map((d) => [d.workItemId, d]));
  assert.equal(queuedById.get(asWorkItemId("601"))?.state, "claimed-active");
  assert.equal(queuedById.get(asWorkItemId("602"))?.state, "claimed-active");
  assert.equal(queuedById.get(asWorkItemId("607"))?.reasonCode, "conwip-ceiling-reached");

  const withHeldAgentReady = evaluateWorkAdmission({
    policy: { ...policy, lowWater: 1, highWater: 1 },
    candidates: [
      {
        workItemId: asWorkItemId("603"),
        state: "open",
        workStatus: "agent-ready",
        labels: ["needs-human"],
      },
      {
        workItemId: asWorkItemId("604"),
        state: "open",
        workStatus: "agent-ready",
        size: "large",
      },
      {
        workItemId: asWorkItemId("607"),
        state: "open",
        priority: "high",
        workStatus: "ready",
      },
    ],
  });
  assert.equal(withHeldAgentReady.occupiedCount, 0);
  assert.deepEqual(withHeldAgentReady.admittedWorkItemIds, [asWorkItemId("607")]);

  const manualAgentReady = evaluateWorkAdmission({
    policy: { ...policy, lowWater: 1, highWater: 1 },
    candidates: [
      {
        workItemId: asWorkItemId("605"),
        state: "open",
        workStatus: "agent-ready",
        explicitManualDispatch: true,
      },
    ],
  });
  assert.deepEqual(manualAgentReady.admittedWorkItemIds, [asWorkItemId("605")]);
  assert.equal(manualAgentReady.admitted[0]?.reasonCode, "admitted-explicit-dispatch");
});
