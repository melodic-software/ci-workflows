import assert from "node:assert/strict";
import test from "node:test";

import { asWorkItemId } from "#shared/kernel/index.ts";
import { completePrText, parsePrRisk } from "#shared/presentation/index.ts";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import schema from "./implement.schema.json" with { type: "json" };
import { allocateWipSlots, claimNextSlotId, classifyOpenPullRequestsForWip } from "./index.ts";

test("claimNextSlotId obeys CQS without mutating input ReadonlySet", () => {
  const occupied = new Set<string>(["slot-1"]);
  const claim = claimNextSlotId(["slot-1", "slot-2", "slot-3"], occupied);

  assert.equal(claim.claimedSlotId, "slot-2");
  assert.equal(occupied.has("slot-2"), false);
  assert.equal(claim.nextOccupiedSlotIds.has("slot-2"), true);
  assert.equal(claim.remainingCapacity, 1);
});

test("allocateWipSlots respects active PRs, hold labels, and CONWIP caps", () => {
  const allocation = allocateWipSlots({
    maxOpenWorkPullRequests: 2,
    openPullRequests: [
      { number: 12, headRefName: "work/slot-1/item-10", workItemId: asWorkItemId("10") },
    ],
    candidates: [
      { workItemId: asWorkItemId("10"), state: "open", labels: [], ready: true },
      { workItemId: asWorkItemId("11"), state: "open", labels: ["needs-human"], ready: true },
      { workItemId: asWorkItemId("14"), state: "open", labels: ["session-owned"], ready: true },
      { workItemId: asWorkItemId("12"), state: "open", labels: [], ready: true },
      { workItemId: asWorkItemId("13"), state: "open", labels: [], ready: true },
    ],
  });

  assert.equal(allocation.allocations.length, 1);
  assert.equal(allocation.allocations[0]?.workItemId, "12");
  assert.equal(allocation.allocations[0]?.slotId, "slot-2");
  assert.equal(allocation.skipped["10"], "active-open-pr");
  assert.equal(allocation.skipped["11"], "human-hold");
  assert.equal(allocation.skipped["14"], "human-hold");
  assert.equal(allocation.skipped["13"], "conwip-ceiling-reached");
  assert.equal(classifyOpenPullRequestsForWip([]).occupiedSlotIds.size, 0);
});

test("allocateWipSlots admits ready and manual-dispatch candidates while deriving PR identity and slot occupancy", () => {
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
        body: "Work on the first half.",
        workItemIds: [asWorkItemId("600")],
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
      { workItemId: asWorkItemId("500"), state: "open", labels: [], ready: true },
      { workItemId: asWorkItemId("600"), state: "open", labels: [], ready: true },
      {
        workItemId: asWorkItemId("502"),
        state: "open",
        labels: [],
        ready: true,
        priority: "medium",
      },
      {
        workItemId: asWorkItemId("700"),
        state: "open",
        labels: [],
        explicitManualDispatch: true,
        priority: "low",
      },
      { workItemId: asWorkItemId("800"), state: "open", labels: ["enhancement"] },
    ],
  });

  assert.equal(allocation.skipped["500"], "active-open-pr");
  assert.equal(allocation.skipped["600"], "active-open-pr");
  assert.equal(allocation.skipped["800"], "missing-ready-status");
  assert.deepEqual(
    allocation.allocations.map((entry) => [entry.workItemId, entry.slotId]),
    [["700", "slot-3"]],
  );
  assert.equal(allocation.skipped["502"], "conwip-ceiling-reached");
});

test("allocateWipSlots keeps an item free when a PR closes the same number in another repository", () => {
  const { allocations, skipped } = allocateWipSlots({
    repository: "example/app",
    maxOpenWorkPullRequests: 5,
    openPullRequests: [
      { number: 1, headRefName: "fix/a", body: "Closes example/other#104\nCloses example/app#105" },
    ],
    candidates: ["104", "105"].map((id) => ({
      workItemId: asWorkItemId(id),
      state: "open",
      labels: [],
      ready: true,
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
      body: "Escape `<!--`.\nCloses #42\nand `-->`.\n<!-- Closes #43 -->\nWrite `Closes #44`.\nRefs: #45",
    },
  ]);
  assert.deepEqual([...activeWorkItemIds], ["42"]);
});

test("allocateWipSlots skips size-large, parent-has-open-sub-issues, and blocked unless explicitManualDispatch is set", () => {
  const cases = [
    { name: "size-large", fields: { size: "large" as const }, expectedSkip: "size-exceeds-cap" },
    {
      name: "parent-has-open-sub-issues",
      fields: { openSubIssuesCount: 2 },
      expectedSkip: "parent-has-open-sub-issues",
    },
    { name: "blocked", fields: { blockedByCount: 1 }, expectedSkip: "blocked-by-dependency" },
  ];

  for (const tc of cases) {
    const autoResult = allocateWipSlots({
      maxOpenWorkPullRequests: 4,
      openPullRequests: [],
      candidates: [
        { workItemId: asWorkItemId("901"), state: "open", ready: true, labels: [], ...tc.fields },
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
          ready: true,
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

test("allocateWipSlots gives no slot for the old label or the old field value", () => {
  const oldLabel = {
    workItemId: asWorkItemId("1"),
    state: "open",
    labels: ["agent-ready"],
  } as const;
  const oldValue = {
    workItemId: asWorkItemId("2"),
    state: "open",
    labels: [],
    workStatus: "agent-ready",
  } as const;
  const { allocations, skipped } = allocateWipSlots({
    maxOpenWorkPullRequests: 4,
    openPullRequests: [],
    candidates: [oldLabel, oldValue, { ...oldValue, workItemId: asWorkItemId("3"), ready: true }],
  });
  assert.deepEqual(
    allocations.map((entry) => entry.workItemId),
    ["3"],
  );
  assert.deepEqual(skipped, { 1: "missing-ready-status", 2: "missing-ready-status" });
});

test("a build can end because of its environment without a person", () => {
  assert.deepEqual(schema.properties.status.enum, [
    "ready",
    "needs-human",
    "harness-problem",
    "already-fixed",
  ]);
});

test("the longest pull request text that the schema accepts is published whole", () => {
  const longest = "x".repeat(schema.properties.pr_body.maxLength);
  const text = "y".repeat(400);
  const risk = parsePrRisk({
    door: "one-way",
    rollback: text,
    blast_radius: text,
    loosened_checks: Array.from({ length: 10 }, () => text),
  });
  const body = completePrText(longest, { summary: "", risk, issueRef: "#7" }, TEXT_RULES);
  assert.ok(body.includes(longest));
  assert.equal(body.split(text).length, 13);
});
