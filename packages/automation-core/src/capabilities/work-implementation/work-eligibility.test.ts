import assert from "node:assert/strict";
import test from "node:test";

import { asWorkItemId } from "#shared/kernel/index.ts";

import { evaluateWorkEligibility } from "./index.ts";

test("evaluateWorkEligibility enforces blockedBy, leaf-only sub-issues, size cap, and failure breakers", () => {
  const openIds = new Set([asWorkItemId("50"), asWorkItemId("51")]);

  const parentIssue = evaluateWorkEligibility(
    { workItemId: asWorkItemId("11"), state: "open", subIssuesSummary: { total: 3, completed: 2 } },
    {},
  );
  assert.equal(parentIssue.eligible, false);
  assert.equal(parentIssue.reasonCode, "parent-has-open-sub-issues");

  const completedParent = evaluateWorkEligibility(
    { workItemId: asWorkItemId("12"), state: "open", subIssuesSummary: { total: 2, completed: 2 } },
    {},
  );
  assert.equal(completedParent.eligible, true);

  const largeIssue = evaluateWorkEligibility(
    { workItemId: asWorkItemId("13"), state: "open", size: "large" },
    {},
  );
  assert.equal(largeIssue.eligible, false);
  assert.equal(largeIssue.reasonCode, "size-exceeds-cap");

  const blockedByBody = evaluateWorkEligibility(
    { workItemId: asWorkItemId("14"), state: "open", body: "Depends on #50" },
    { openIds },
  );
  assert.equal(blockedByBody.eligible, false);
  assert.equal(blockedByBody.reasonCode, "blocked-by-dependency");

  const blockedByLabel = evaluateWorkEligibility(
    { workItemId: asWorkItemId("15"), state: "open", labels: ["status:blocked"] },
    {},
  );
  assert.equal(blockedByLabel.eligible, false);
  assert.equal(blockedByLabel.reasonCode, "blocked-label");

  const circuitBreaker = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId("16"),
      state: "open",
      latestFailure: { failureClass: "max-turns", attempt: 1 },
    },
    {},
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
      { workItemId: asWorkItemId("20"), state: "open", ...tc.fields },
      {},
    );
    assert.equal(autoDecision.eligible, false, `auto ${tc.name}`);
    assert.equal(autoDecision.reasonCode, tc.expectedCode, `auto ${tc.name}`);

    const manualDecision = evaluateWorkEligibility(
      { workItemId: asWorkItemId("20"), state: "open", explicitManualDispatch: true, ...tc.fields },
      {},
    );
    assert.equal(manualDecision.eligible, true, `manual ${tc.name}`);
    assert.equal(manualDecision.reasonCode, "admitted-explicit-dispatch", `manual ${tc.name}`);
  }
});

test("max-turns resumes only with its own valid checkpoint below the attempt cap", () => {
  const cooldown = "2026-09-10T12:00:00Z";
  const deadline = Date.parse(cooldown);
  const check = (maxTurnsNextAfter: string, nowMs: number, attempt = 1) =>
    evaluateWorkEligibility(
      {
        workItemId: asWorkItemId("17"),
        state: "open",
        latestFailure: {
          failureClass: "max-turns",
          attempt,
          nextAfter: cooldown,
          maxTurnsNextAfter,
        },
      },
      { maxFailureAttempts: 2, nowMs },
    );
  assert.equal(check("", deadline + 1).reasonCode, "failure-circuit-breaker");
  assert.equal(check("invalid", deadline + 1).reasonCode, "failure-circuit-breaker");
  assert.equal(check(cooldown, deadline - 1).reasonCode, "active-cooldown");
  assert.equal(check(cooldown, deadline + 1).eligible, true);
  assert.equal(check(cooldown, deadline + 1, 2).reasonCode, "failure-circuit-breaker");
});

for (const [name, fields, reasonCode, reason] of [
  ["is closed", { state: "closed" }, "item-closed", "work item is closed"],
  ["has a hold label", { labels: ["needs-human"] }, "human-hold", "work item carries a hold label"],
  [
    "has an open pull request",
    { activePullRequestExists: true },
    "active-open-pr",
    "active open pull request exists",
  ],
  [
    "failed too often",
    { latestFailure: { failureClass: "infrastructure", attempt: 2 } },
    "failure-circuit-breaker",
    "latest work-failure marker reached attempt=2 (circuit breaker open)",
  ],
] as const) {
  test(`evaluateWorkEligibility refuses an issue that ${name}`, () => {
    assert.deepEqual(
      evaluateWorkEligibility({ workItemId: asWorkItemId("18"), state: "open", ...fields }, {}),
      { eligible: false, reasonCode, reason },
    );
  });
}
