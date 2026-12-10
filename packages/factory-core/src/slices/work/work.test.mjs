import assert from "node:assert/strict";
import { test } from "node:test";

import {
  allocateWipSlots,
  classifyOpenPullRequestsForWip,
  getWipCandidateSkipReason,
  parseLatestWorkFailureMarker,
} from "./index.mjs";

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

test("allocateWipSlots separates claimedIssues from activeWork so human/draft PRs prevent duplicates without starving WIP slots", () => {
  const allocation = allocateWipSlots({
    maxConcurrent: 4,
    activeWork: [],
    claimedIssues: [21434, 21424, 21361, 21322],
    candidates: [
      { number: 21434, priority: "critical", labels: [] },
      { number: 21424, priority: "high", labels: [] },
      { number: 21400, priority: "medium", labels: [] },
      { number: 21401, priority: "low", labels: [] },
    ],
  });

  assert.equal(allocation.activeCount, 0);
  assert.equal(allocation.availableSlots, 4);
  assert.equal(allocation.saturated, false);
  assert.deepEqual(
    allocation.assignments.map((a) => [a.slotId, a.issueNumber]),
    [
      ["slot-1", 21400],
      ["slot-2", 21401],
    ],
  );
});

test("allocateWipSlots honors explicit single-issue dispatch alongside unrelated claimedIssues and still caps autonomous activeWork", () => {
  const explicitDispatch = allocateWipSlots({
    maxConcurrent: 4,
    activeWork: [{ issueNumber: -9001, slotId: "slot-1" }],
    claimedIssues: [21434, 21424, 21361, 21322, 0, -5, Number.NaN],
    candidates: [{ number: 21500, priority: "critical", labels: [] }],
  });
  assert.equal(explicitDispatch.activeCount, 1);
  assert.equal(explicitDispatch.availableSlots, 3);
  assert.equal(explicitDispatch.saturated, false);
  assert.deepEqual(
    explicitDispatch.assignments.map((a) => [a.slotId, a.issueNumber]),
    [["slot-2", 21500]],
  );

  const saturatedAutonomous = allocateWipSlots({
    maxConcurrent: 2,
    activeWork: [
      { issueNumber: 101, slotId: "slot-1" },
      { issueNumber: -9002, slotId: "slot-2" },
    ],
    claimedIssues: [101, 202],
    candidates: [{ number: 303, priority: "critical", labels: ["main-red"] }],
  });
  assert.equal(saturatedAutonomous.activeCount, 2);
  assert.equal(saturatedAutonomous.availableSlots, 0);
  assert.equal(saturatedAutonomous.saturated, true);
  assert.deepEqual(saturatedAutonomous.assignments, []);
});

test("classifyOpenPullRequestsForWip and allocateWipSlots(openPullRequests) separate human/draft PRs, Dependabot PRs, and autonomous factory PRs", () => {
  const openPullRequests = [
    {
      number: 21434,
      isDraft: true,
      body: "Closes #21434",
      headRef: "feat/human-1",
      authorLogin: "alice",
      authorType: "User",
    },
    {
      number: 21424,
      isDraft: false,
      body: "Fixes #21424 and Resolves #21425",
      headRef: "fix/human-2",
      authorLogin: "bob",
      authorType: "User",
    },
    {
      number: 21450,
      isDraft: false,
      body: "Upstream release notes:\nFixes #999",
      headRef: "dependabot/npm/pkg",
      authorLogin: "dependabot[bot]",
      authorType: "Bot",
    },
    {
      number: 21451,
      isDraft: false,
      body: "Automated branch without body closing tag",
      headRef: "factory/issue-500",
      authorLogin: "alice",
      authorType: "User",
    },
    {
      number: 21452,
      isDraft: false,
      body: "Fixes #501",
      headRef: "fix/bot-work",
      authorLogin: "factory-app[bot]",
      authorType: "Bot",
    },
  ];

  const classified = classifyOpenPullRequestsForWip(openPullRequests);
  assert.deepEqual(
    classified.activeWork.map((item) => item.issueNumber),
    [500, 501],
  );
  assert.deepEqual(
    [...classified.claimedIssues].sort((a, b) => a - b),
    [500, 501, 21424, 21425, 21434],
  );

  const alloc = allocateWipSlots({
    maxConcurrent: 4,
    activeWork: [{ issueNumber: -900, slotId: "slot-1" }],
    openPullRequests,
    candidates: [
      { number: 21434, priority: "critical", labels: [] },
      { number: 21425, priority: "critical", labels: [] },
      { number: 999, priority: "high", labels: [] },
    ],
  });
  assert.equal(alloc.activeCount, 3);
  assert.equal(alloc.availableSlots, 1);
  assert.equal(alloc.saturated, false);
  assert.deepEqual(
    alloc.assignments.map((a) => [a.slotId, a.issueNumber]),
    [["slot-4", 999]],
  );
});

test("classifyOpenPullRequestsForWip excludes renovate and non-factory bots from WIP slots and enforces word boundaries on issue keywords", () => {
  const classified = classifyOpenPullRequestsForWip([
    {
      number: 301,
      body: "Upstream changelog:\nFixes #700",
      headRef: "renovate/eslint-9.x",
      authorLogin: "renovate[bot]",
      authorType: "Bot",
    },
    {
      number: 302,
      body: "Sync standards\nRefs: #701",
      headRef: "standards-sync/2026-12-09",
      authorLogin: "melodic-standards-sync[bot]",
      authorType: "Bot",
    },
    {
      number: 303,
      body: "Release train\nCloses #702",
      headRef: "release-please--branches--main",
      authorLogin: "release-please[bot]",
      authorType: "Bot",
    },
    {
      number: 304,
      body: "Document prefixes #703 without closing keywords",
      headRef: "docs/prefixes",
      authorLogin: "alice",
      authorType: "User",
    },
    {
      number: 305,
      body: "Fix #704\nCloses: #705\nResolved #706",
      headRef: "fix/keywords",
      authorLogin: "bob",
      authorType: "User",
    },
  ]);

  assert.deepEqual(classified.activeWork, []);
  assert.deepEqual(
    [...classified.claimedIssues].sort((a, b) => a - b),
    [701, 702, 704, 705, 706],
  );
});

test("allocateWipSlots excludes Size: large issues and circuit-breaker failure markers while admitting expired cooldowns", () => {
  const nowIso = "2026-12-10T01:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  const parsedLatest = parseLatestWorkFailureMarker([
    {
      body: "<!-- factory-work-failure class=other attempt=1 next-after=2026-12-10T00:15:00.000Z -->",
    },
    {
      body: "<!-- factory-work-failure class=rate-limit next-after=2026-12-10T01:15:00.000Z -->",
    },
  ]);
  assert.deepEqual(parsedLatest, {
    failureClass: "rate-limit",
    attempt: 1,
    nextAfter: "2026-12-10T01:15:00.000Z",
  });

  const rateLimitAfterMaxTurns = parseLatestWorkFailureMarker([
    {
      body: "<!-- factory-work-failure class=max-turns attempt=1 -->",
    },
    {
      body: "<!-- factory-work-failure class=rate-limit next-after=2026-12-10T00:15:00.000Z -->",
    },
  ]);
  assert.deepEqual(rateLimitAfterMaxTurns, {
    failureClass: "max-turns",
    attempt: 1,
    nextAfter: "2026-12-10T00:15:00.000Z",
  });
  assert.equal(
    getWipCandidateSkipReason(
      { number: 99, labels: [], latestFailure: rateLimitAfterMaxTurns },
      nowMs,
    ),
    "failure-max-turns",
  );

  const rateLimitAfterCircuitOpen = parseLatestWorkFailureMarker([
    {
      body: "<!-- factory-work-failure class=push-work attempt=2 next-after=2026-12-09T20:00:00.000Z -->",
    },
    {
      body: "<!-- factory-work-failure class=rate-limit next-after=2026-12-10T00:15:00.000Z -->",
    },
  ]);
  assert.deepEqual(rateLimitAfterCircuitOpen, {
    failureClass: "push-work",
    attempt: 2,
    nextAfter: "2026-12-10T00:15:00.000Z",
  });
  assert.equal(
    getWipCandidateSkipReason(
      { number: 98, labels: [], latestFailure: rateLimitAfterCircuitOpen },
      nowMs,
    ),
    "failure-max-attempts",
  );

  assert.equal(
    getWipCandidateSkipReason({ number: 1, labels: [], size: "Large" }, nowMs),
    "size-large",
  );
  assert.equal(
    getWipCandidateSkipReason(
      {
        number: 2,
        labels: [],
        latestFailure: { failureClass: "max-turns", attempt: 1 },
      },
      nowMs,
    ),
    "failure-max-turns",
  );
  assert.equal(
    getWipCandidateSkipReason(
      {
        number: 3,
        labels: [],
        latestFailure: {
          failureClass: "push-work",
          attempt: 2,
          nextAfter: "2026-12-09T20:00:00.000Z",
        },
      },
      nowMs,
    ),
    "failure-max-attempts",
  );
  assert.equal(
    getWipCandidateSkipReason(
      { number: 4, labels: [], latestFailure: parsedLatest },
      nowMs,
    ),
    "failure-cooldown",
  );
  assert.equal(
    getWipCandidateSkipReason(
      {
        number: 5,
        labels: [],
        size: "medium",
        latestFailure: {
          failureClass: "other",
          attempt: 1,
          nextAfter: "2026-12-10T01:00:00.000Z",
        },
      },
      nowMs,
    ),
    null,
  );

  const alloc = allocateWipSlots({
    maxConcurrent: 4,
    activeWork: [],
    nowIso,
    candidates: [
      { number: 10, priority: "critical", labels: [], size: "large" },
      {
        number: 11,
        priority: "critical",
        labels: [],
        latestFailure: { failureClass: "max-turns", attempt: 1 },
      },
      {
        number: 12,
        priority: "critical",
        labels: [],
        latestFailure: {
          failureClass: "other",
          attempt: 2,
          nextAfter: "2026-12-09T00:00:00.000Z",
        },
      },
      {
        number: 13,
        priority: "critical",
        labels: [],
        latestFailure: {
          failureClass: "rate-limit",
          nextAfter: "2026-12-10T01:05:00.000Z",
        },
      },
      {
        number: 14,
        priority: "high",
        labels: [],
        size: "small",
        latestFailure: {
          failureClass: "other",
          attempt: 1,
          nextAfter: "2026-12-10T00:59:59.000Z",
        },
      },
      {
        number: 15,
        priority: "medium",
        labels: [],
        latestFailure: {
          failureClass: "rate-limit",
          nextAfter: "2026-12-10T00:45:00.000Z",
        },
      },
    ],
  });

  assert.deepEqual(
    alloc.assignments.map((a) => [a.slotId, a.issueNumber]),
    [
      ["slot-1", 14],
      ["slot-2", 15],
    ],
  );
});
