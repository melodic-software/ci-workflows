import assert from "node:assert/strict";
import test from "node:test";

import { asWorkItemId } from "#shared/kernel/index.ts";

import {
  allocateWipSlots,
  claimNextSlotId,
  classifyOpenPullRequestsForWip,
  renderWorkImplementationComment,
} from "./index.ts";

test("claimNextSlotId obeys CQS without mutating input ReadonlySet", () => {
  const occupied = new Set<string>(["slot-1"]);
  const claim = claimNextSlotId(["slot-1", "slot-2", "slot-3"], occupied);

  assert.equal(claim.claimedSlotId, "slot-2");
  assert.equal(occupied.has("slot-2"), false);
  assert.equal(claim.nextOccupiedSlotIds.has("slot-2"), true);
  assert.equal(claim.remainingCapacity, 1);
});

test("allocateWipSlots respects active PRs, ready labels, and CONWIP caps", () => {
  const allocation = allocateWipSlots({
    maxOpenWorkPullRequests: 2,
    openPullRequests: [
      {
        number: 12,
        headRefName: "work/slot-1/item-10",
        workItemId: asWorkItemId("10"),
      },
    ],
    candidates: [
      {
        workItemId: asWorkItemId("10"),
        state: "open",
        labels: ["agent-ready"],
      },
      {
        workItemId: asWorkItemId("11"),
        state: "open",
        labels: ["agent-ready", "needs-human"],
      },
      {
        workItemId: asWorkItemId("14"),
        state: "open",
        labels: ["agent-ready", "session-owned"],
      },
      {
        workItemId: asWorkItemId("12"),
        state: "open",
        labels: ["agent-ready"],
      },
      {
        workItemId: asWorkItemId("13"),
        state: "open",
        labels: ["agent-ready"],
      },
    ],
  });

  assert.equal(allocation.allocations.length, 1);
  assert.equal(allocation.allocations[0]?.workItemId, "12");
  assert.equal(allocation.allocations[0]?.slotId, "slot-2");
  assert.equal(allocation.skipped["10"], "active-open-pr");
  assert.equal(allocation.skipped["11"], "human-hold-label");
  assert.equal(allocation.skipped["14"], "human-hold-label");
  assert.equal(allocation.skipped["13"], "conwip-limit-reached");
  assert.equal(classifyOpenPullRequestsForWip([]).occupiedSlotIds.size, 0);
});

test("the work result comment starts with its marker and opens its notes", () => {
  const card = renderWorkImplementationComment({
    workItemId: asWorkItemId("77"),
    outcome: "failed",
    slotId: "slot-1",
    sha: "deadbeef1234",
    attempt: 2,
    summary: "Unit tests failed",
    details: ["Check pagination loop test"],
  });
  assert.match(card, /^<!-- automation-work-implementation -->/m);
  assert.match(card, /<details open>/);
});

test("allocateWipSlots admits field-ready and manual-dispatch candidates while deriving PR identity and slot occupancy", () => {
  const allocation = allocateWipSlots({
    maxOpenWorkPullRequests: 3,
    openPullRequests: [
      {
        number: 201,
        headRefName: "automation/issue-500",
        body: "Automated fix without slot branch suffix",
        authorLogin: "github-actions[bot]",
        authorType: "Bot",
      },
      {
        number: 202,
        headRefName: "fix/bot-cleanup",
        body: "Resolves #501\nDoes not resolve #502",
        authorLogin: "melodic-automation-lanes[bot]",
        authorType: "Bot",
      },
      {
        number: 203,
        headRefName: "feat/human-draft",
        body: "Refs: #600",
        authorLogin: "alice",
        authorType: "User",
        isDraft: true,
      },
      {
        number: 204,
        headRefName: "dependabot/npm/ajv-8",
        body: "Fixes #700",
        authorLogin: "dependabot[bot]",
        authorType: "Bot",
      },
    ],
    activeWork: [{ issueNumber: 500, slotId: "slot-1" }],
    candidates: [
      {
        workItemId: asWorkItemId("500"),
        state: "open",
        labels: [],
        workStatus: "agent-ready",
      },
      {
        workItemId: asWorkItemId("600"),
        state: "open",
        labels: [],
        workStatus: "agent-ready",
      },
      {
        workItemId: asWorkItemId("502"),
        state: "open",
        labels: [],
        workStatus: "agent-ready",
        priority: "medium",
      },
      {
        workItemId: asWorkItemId("700"),
        state: "open",
        labels: [],
        explicitManualDispatch: true,
        priority: "low",
      },
      {
        workItemId: asWorkItemId("800"),
        state: "open",
        labels: ["enhancement"],
      },
    ],
  });

  assert.equal(allocation.skipped["500"], "active-open-pr");
  assert.equal(allocation.skipped["600"], "active-open-pr");
  assert.equal(allocation.skipped["800"], "missing-ready-label");
  assert.deepEqual(
    allocation.allocations.map((entry) => [entry.workItemId, entry.slotId]),
    [["700", "slot-3"]],
  );
  assert.equal(allocation.skipped["502"], "conwip-limit-reached");
});

test("allocateWipSlots keeps an item free when a PR closes the same number in another repository", () => {
  const { allocations, skipped } = allocateWipSlots({
    repository: "example/app",
    maxOpenWorkPullRequests: 5,
    openPullRequests: [
      {
        number: 1,
        headRefName: "fix/a",
        body: "Closes example/other#104\nCloses example/app#105",
      },
    ],
    candidates: ["104", "105"].map((id) => ({
      workItemId: asWorkItemId(id),
      state: "open",
      labels: ["agent-ready"],
    })),
  });
  assert.deepEqual(
    allocations.map((entry) => entry.workItemId),
    ["104"],
  );
  assert.deepEqual(skipped, { 105: "active-open-pr" });
});

test("a pull request names its work item between comment markers that people see as code", () => {
  const { activeWorkItemIds } = classifyOpenPullRequestsForWip([
    {
      number: 5,
      headRefName: "fix/markers",
      body: "Escape `<!--`.\nRefs #42\nand `-->`.\n<!-- Refs #43 -->\nWrite `Refs #44`.",
    },
  ]);
  assert.deepEqual([...activeWorkItemIds], ["42"]);
});

test("allocateWipSlots skips size-large, parent-has-open-sub-issues, and blocked unless explicitManualDispatch is set", () => {
  const cases = [
    {
      name: "size-large",
      fields: { size: "large" as const },
      expectedSkip: "size-large",
    },
    {
      name: "parent-has-open-sub-issues",
      fields: { openSubIssuesCount: 2 },
      expectedSkip: "parent-has-open-sub-issues",
    },
    {
      name: "blocked",
      fields: { blockedByCount: 1 },
      expectedSkip: "blocked",
    },
  ];

  for (const tc of cases) {
    const autoResult = allocateWipSlots({
      maxOpenWorkPullRequests: 4,
      openPullRequests: [],
      candidates: [
        {
          workItemId: asWorkItemId("901"),
          state: "open",
          workStatus: "agent-ready",
          labels: [],
          ...tc.fields,
        },
      ],
    });
    assert.deepEqual(autoResult.allocations, [], `auto ${tc.name} should not allocate`);
    assert.equal(autoResult.skipped["901"], tc.expectedSkip, `auto ${tc.name}`);

    const manualResult = allocateWipSlots({
      maxOpenWorkPullRequests: 4,
      openPullRequests: [],
      candidates: [
        {
          workItemId: asWorkItemId("901"),
          state: "open",
          workStatus: "agent-ready",
          labels: [],
          explicitManualDispatch: true,
          ...tc.fields,
        },
      ],
    });
    assert.deepEqual(
      manualResult.allocations.map((entry) => entry.workItemId),
      ["901"],
      `manual ${tc.name} should allocate`,
    );
    assert.equal(manualResult.skipped["901"], undefined, `manual ${tc.name}`);
  }
});
