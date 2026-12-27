import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import { asWorkItemId } from "#shared/kernel/index.ts";

import { evaluateWorkAdmission, evaluateWorkEligibility } from "./index.ts";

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

test("max-turns resumes only with its own valid checkpoint below the attempt cap", () => {
  const cooldown = "2026-09-10T12:00:00Z";
  const deadline = Date.parse(cooldown);
  const check = (maxTurnsNextAfter: string, nowMs: number, attempt = 1) =>
    evaluateWorkEligibility(
      {
        workItemId: asWorkItemId("17"),
        state: "open",
        workStatus: "agent-ready",
        latestFailure: {
          failureClass: "max-turns",
          attempt,
          nextAfter: cooldown,
          maxTurnsNextAfter,
        },
      },
      {
        policy: {
          ...DEFAULT_AUTOMATION_CONFIG.workAdmission,
          enabled: true,
          maxFailureAttempts: 2,
        },
        nowMs,
      },
    );
  assert.equal(check("", deadline + 1).reasonCode, "failure-circuit-breaker");
  assert.equal(check("invalid", deadline + 1).reasonCode, "failure-circuit-breaker");
  assert.equal(check(cooldown, deadline - 1).reasonCode, "active-cooldown");
  assert.equal(check(cooldown, deadline + 1).eligible, true);
  assert.equal(check(cooldown, deadline + 1, 2).reasonCode, "failure-circuit-breaker");
});
