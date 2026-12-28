import assert from "node:assert/strict";
import test from "node:test";

import { parseGitHubPrSnapshot } from "#shared/code-hosting/index.ts";
import { formatUnblockRoundMarker } from "#shared/presentation/index.ts";

import {
  buildUnblockPrompt,
  computeAttemptKey,
  evaluateAutoResolvableThreads,
  evaluateUnblockEligibility,
  normalizeFailingChecks,
  parseLatestUnblockMarker,
  renderUnblockStatusComment,
  validateResolvedThreads,
} from "./index.ts";

const openSnapshot = (fields: {
  readonly number: number;
  readonly headSha: string;
  readonly checks: readonly Record<string, unknown>[];
  readonly mergeable?: string;
}) =>
  parseGitHubPrSnapshot({
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    unresolvedThreads: [],
    ...fields,
  });

test("unblock eligibility respects human holds, attempt caps, and mode routing", () => {
  const snapshot = openSnapshot({
    number: 301,
    headSha: "112233445566",
    checks: [{ name: "unit-tests", kind: "check", state: "FAILURE" }],
  });

  const eligible = evaluateUnblockEligibility({
    snapshot,
    labels: ["agent-ready"],
    authorLogin: "github-actions[bot]",
    attemptCount: 1,
  });
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.targetMode, "fix-checks");

  const held = evaluateUnblockEligibility({
    snapshot,
    labels: ["needs-human"],
    authorLogin: "github-actions[bot]",
    attemptCount: 0,
  });
  assert.equal(held.eligible, false);

  const sessionHeld = evaluateUnblockEligibility({
    snapshot,
    labels: ["needs-session"],
    authorLogin: "github-actions[bot]",
    attemptCount: 0,
  });
  assert.equal(sessionHeld.eligible, false);

  for (const triggerEvent of ["workflow_run", "workflow_dispatch"]) {
    const sessionOwned = evaluateUnblockEligibility({
      snapshot,
      labels: ["Session-Owned"],
      authorLogin: "github-actions[bot]",
      attemptCount: 0,
      triggerEvent,
    });
    assert.equal(sessionOwned.eligible, false, triggerEvent);
    assert.match(sessionOwned.reason, /^session-owned-pr\b/u, triggerEvent);
  }

  const inMergeQueue = evaluateUnblockEligibility({
    snapshot,
    labels: [],
    authorLogin: "github-actions[bot]",
    attemptCount: 3,
    maxAttempts: 3,
    isInMergeQueue: true,
  });
  assert.equal(inMergeQueue.eligible, false);
  assert.equal(inMergeQueue.targetMode, "none");
  assert.match(inMergeQueue.reason, /merge queue/u);

  const snapshotQueued = evaluateUnblockEligibility({
    snapshot: { ...snapshot, isInMergeQueue: true },
    labels: [],
    authorLogin: "github-actions[bot]",
    attemptCount: 0,
  });
  assert.equal(snapshotQueued.eligible, false);
  assert.match(snapshotQueued.reason, /merge queue/u);

  for (const depInput of [
    { authorLogin: "dependabot[bot]" },
    { authorLogin: "dependabot", isBotAuthor: true },
  ]) {
    const depCheck = evaluateUnblockEligibility({
      snapshot,
      labels: [],
      ...depInput,
      attemptCount: 0,
      mergeStateStatus: "DIRTY",
      syncStaleBase: true,
    });
    assert.equal(depCheck.eligible, false);
    assert.match(depCheck.reason, /Dependabot/u);
  }
});

test("failing check normalizer applies D4 log elision and builds CQS-clean prompt", () => {
  const snapshot = openSnapshot({
    number: 301,
    headSha: "112233445566",
    checks: [{ name: "ci", kind: "check", state: "FAILURE" }],
  });

  const rawLog = [
    "2026-12-13T10:00:00.000Z ##[group]Set up job",
    "2026-12-13T10:00:01.000Z Current runner version: 2.321.0",
    "2026-12-13T10:00:02.000Z ##[endgroup]",
    "2026-12-13T10:00:03.000Z AssertionError: expected true",
    "2026-12-13T10:00:04.000Z     at test (a.test.ts:10:2)",
  ].join("\n");

  const normalized = normalizeFailingChecks(snapshot.checks, { ci: rawLog });
  assert.equal(normalized.length, 1);
  assert.doesNotMatch(normalized[0]?.elidedLog ?? "", /2026-12-13T/);

  const prompt = buildUnblockPrompt({
    snapshot,
    targetMode: "fix-checks",
    failingChecks: normalized,
    unresolvedThreadNotes: ["ping @reviewer"],
  });
  assert.match(prompt.promptText, /AssertionError: expected true/);
  assert.match(prompt.promptText, /@\u200Breviewer/);
  assert.deepEqual(prompt.includedCheckNames, ["ci"]);
});

test("thread resolution safeguards manual threads and reads canonical unblock markers", () => {
  const threads = [
    {
      id: "t-bot",
      resolved: false,
      outdated: true,
      authorLogin: "chatgpt-codex-connector",
      autoResolvable: true,
    },
    { id: "t-human", resolved: false, outdated: false, authorLogin: "alice" },
  ];
  const classified = evaluateAutoResolvableThreads(threads);
  assert.deepEqual(classified.autoResolvableThreadIds, ["t-bot"]);
  assert.deepEqual(classified.manualThreadIds, ["t-human"]);

  const badValidation = validateResolvedThreads(
    threads,
    threads.map((thread) => ({ ...thread, resolved: true })),
    new Set(classified.autoResolvableThreadIds),
  );
  assert.equal(badValidation.valid, false);
  assert.deepEqual(badValidation.improperlyResolvedIds, ["t-human"]);

  const card = renderUnblockStatusComment({
    prNumber: 301,
    sha: "112233445566",
    outcome: "resolved",
    attempt: 1,
    summary: "CI checks now pass",
    details: ["Re-ran tests"],
  });
  assert.match(card, /^<!-- automation-unblock-pull-request -->/m);
  assert.match(card, /<details>/);
  assert.equal(parseLatestUnblockMarker([card]).source, "automation");
  assert.deepEqual(
    parseLatestUnblockMarker([
      "<!-- non-canonical-unblock -->\n<!-- non-canonical-unblock:v1 sha=abc attempt=2 -->\nignored",
    ]),
    { found: false, source: "none" },
  );
  assert.equal(
    parseLatestUnblockMarker([
      "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 status=unblocked round=1 sha=abc -->",
    ]).found,
    false,
  );
  const fellThrough = parseLatestUnblockMarker([
    "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=abc attempt=1 -->",
    "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 status=push-failed round=2 sha=def -->",
  ]);
  assert.equal(fellThrough.sha, "abc");
  assert.equal(fellThrough.attempt, 1);
});

test("computeAttemptKey scopes merge_group failures without masking prior non-push unblocks and round-trips through round markers", () => {
  const head = "a".repeat(40);
  const mgSha1 = "b".repeat(40);
  const mgSha2 = "c".repeat(40);

  assert.equal(computeAttemptKey({ headSha: "" }), "");
  assert.equal(computeAttemptKey({ headSha: head.toUpperCase() }), head);
  assert.equal(computeAttemptKey({ headSha: head, triggerEvent: "workflow_run" }), head);
  assert.equal(
    computeAttemptKey({
      headSha: head,
      failedHeadSha: head,
      triggerEvent: "pull_request",
    }),
    head,
  );

  const mgKey1 = computeAttemptKey({
    headSha: head,
    failedHeadSha: mgSha1,
    triggerEvent: "merge_group",
  });
  const mgKey2 = computeAttemptKey({
    headSha: head,
    failedHeadSha: mgSha2,
    triggerEvent: "merge_group",
  });
  const mgNoSha = computeAttemptKey({
    headSha: head,
    triggerEvent: "merge_group",
  });

  assert.equal(mgKey1, `${head}:merge_group:${mgSha1}`);
  assert.notEqual(mgKey1, head);
  assert.notEqual(mgKey1, mgKey2);
  assert.equal(mgNoSha, `${head}:merge_group`);
  assert.notEqual(mgNoSha, head);

  assert.equal(
    computeAttemptKey({ headSha: head, failedHeadSha: mgSha1 }),
    `${head}:failed:${mgSha1}`,
  );
  assert.notEqual(
    computeAttemptKey({ headSha: "a:merge_group" }),
    computeAttemptKey({ headSha: "a", triggerEvent: "merge_group" }),
  );

  const marker = formatUnblockRoundMarker(mgKey1, 2);
  const parsed = parseLatestUnblockMarker([marker]);
  assert.equal(parsed.found, true);
  assert.equal(parsed.sha, mgKey1);
  assert.equal(parsed.attempt, 2);
});

test("evaluateUnblockEligibility admits BEHIND PRs only when syncStaleBase is enabled and preserves merge_group source in prompt", () => {
  const cleanSnapshot = openSnapshot({
    number: 302,
    headSha: "112233445566",
    checks: [],
  });

  assert.equal(
    evaluateUnblockEligibility({
      snapshot: cleanSnapshot,
      labels: [],
      authorLogin: "maintainer",
      attemptCount: 0,
      mergeStateStatus: "BEHIND",
    }).eligible,
    false,
  );

  const behindEligible = evaluateUnblockEligibility({
    snapshot: cleanSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    mergeStateStatus: "BEHIND",
    syncStaleBase: true,
  });
  assert.equal(behindEligible.eligible, true);
  assert.equal(behindEligible.targetMode, "rebase");

  const behindHeld = evaluateUnblockEligibility({
    snapshot: cleanSnapshot,
    labels: ["needs-human"],
    authorLogin: "maintainer",
    attemptCount: 0,
    mergeStateStatus: "BEHIND",
    syncStaleBase: true,
  });
  assert.equal(behindHeld.eligible, false);

  const normalized = normalizeFailingChecks(
    [
      {
        name: "Queue Check",
        kind: "check",
        state: "FAILURE",
        source: "merge_group",
      },
    ],
    { "Queue Check": "AssertionError: boom" },
  );
  assert.equal(normalized[0]?.source, "merge_group");
  const prompt = buildUnblockPrompt({
    snapshot: cleanSnapshot,
    targetMode: "fix-checks",
    failingChecks: normalized,
  });
  assert.match(prompt.promptText, /Queue Check \(source: merge_group\)/u);
});

test("evaluateUnblockEligibility rebases a PR whose merge state is DIRTY", () => {
  const decision = evaluateUnblockEligibility({
    snapshot: openSnapshot({
      number: 306,
      headSha: "334455667788",
      checks: [],
      mergeable: "UNKNOWN",
    }),
    labels: [],
    authorLogin: "octocat",
    attemptCount: 0,
    mergeStateStatus: "DIRTY",
  });
  assert.equal(decision.eligible, true);
  assert.equal(decision.targetMode, "rebase");
});

test("evaluateUnblockEligibility pauses non-break-glass PRs when baseBranchHealth is red and permits deterministic-only Dependabot fixes", () => {
  const failingSnapshot = openSnapshot({
    number: 305,
    headSha: "223344556677",
    checks: [{ name: "unit-tests", kind: "check", state: "FAILURE" }],
  });

  const pausedOnRedMain = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    baseBranchHealth: "red",
    isBreakGlassPr: false,
  });
  assert.equal(pausedOnRedMain.eligible, false);
  assert.equal(pausedOnRedMain.targetMode, "none");
  assert.match(pausedOnRedMain.reason, /Base branch is red/u);

  const breakGlassAllowed = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: ["break-glass"],
    authorLogin: "maintainer",
    attemptCount: 0,
    baseBranchHealth: "red",
    isBreakGlassPr: true,
  });
  assert.equal(breakGlassAllowed.eligible, true);
  assert.equal(breakGlassAllowed.targetMode, "fix-checks");

  const dependabotDeterministic = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "dependabot[bot]",
    attemptCount: 0,
    baseBranchHealth: "green",
    allowDeterministicDependabotFix: true,
  });
  assert.equal(dependabotDeterministic.eligible, true);
  assert.equal(dependabotDeterministic.targetMode, "fix-checks");
  assert.equal(dependabotDeterministic.deterministicOnly, true);

  const dependabotConflicting = evaluateUnblockEligibility({
    snapshot: { ...failingSnapshot, mergeable: "CONFLICTING" },
    labels: [],
    authorLogin: "dependabot[bot]",
    attemptCount: 0,
    baseBranchHealth: "green",
    allowDeterministicDependabotFix: true,
  });
  assert.equal(dependabotConflicting.eligible, false);
});

test("evaluateUnblockEligibility enforces configurable active-session-cooldown for recent non-bot commits", () => {
  const failingSnapshot = openSnapshot({
    number: 306,
    headSha: "334455667788",
    checks: [{ name: "unit-tests", kind: "check", state: "FAILURE" }],
  });
  const nowIso = "2026-12-25T18:30:00Z";

  const withinDefaultCooldown = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    headCommitTimestamp: "2026-12-25T18:25:00Z",
    headCommitAuthorLogin: "maintainer",
    headCommitAuthorIsBot: false,
    nowIso,
  });
  assert.equal(withinDefaultCooldown.eligible, false);
  assert.equal(withinDefaultCooldown.targetMode, "none");
  assert.equal(withinDefaultCooldown.reason, "active-session-cooldown");
  assert.equal(withinDefaultCooldown.cooldown?.active, true);
  assert.equal(withinDefaultCooldown.cooldown?.cooldownMinutes, 20);
  assert.equal(withinDefaultCooldown.cooldown?.remainingMinutes, 15);

  const afterDefaultCooldown = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    headCommitTimestamp: "2026-12-25T18:09:00Z",
    headCommitAuthorLogin: "maintainer",
    headCommitAuthorIsBot: false,
    nowIso,
  });
  assert.equal(afterDefaultCooldown.eligible, true);
  assert.equal(afterDefaultCooldown.targetMode, "fix-checks");

  const disabledCooldown = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    headCommitTimestamp: "2026-12-25T18:29:00Z",
    headCommitAuthorLogin: "maintainer",
    headCommitAuthorIsBot: false,
    activeAuthorCooldownMinutes: 0,
    nowIso,
  });
  assert.equal(disabledCooldown.eligible, true);

  const botCommitExempt = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    headCommitTimestamp: "2026-12-25T18:29:00Z",
    headCommitAuthorLogin: "melodic-automation-lanes[bot]",
    headCommitAuthorIsBot: true,
    nowIso,
  });
  assert.equal(botCommitExempt.eligible, true);

  const customCooldownActive = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    headCommitTimestamp: "2026-12-25T18:21:00Z",
    headCommitAuthorLogin: "maintainer",
    activeAuthorCooldownMinutes: 10,
    nowIso,
  });
  assert.equal(customCooldownActive.eligible, false);
  assert.equal(customCooldownActive.reason, "active-session-cooldown");

  const manualDispatchBypass = evaluateUnblockEligibility({
    snapshot: failingSnapshot,
    labels: [],
    authorLogin: "maintainer",
    attemptCount: 0,
    headCommitTimestamp: "2026-12-25T18:29:00Z",
    headCommitAuthorLogin: "maintainer",
    headCommitAuthorIsBot: false,
    triggerEvent: "workflow_dispatch",
    nowIso,
  });
  assert.equal(manualDispatchBypass.eligible, true);
  assert.equal(manualDispatchBypass.targetMode, "fix-checks");
});
