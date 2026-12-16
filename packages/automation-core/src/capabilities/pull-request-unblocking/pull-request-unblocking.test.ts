import assert from "node:assert/strict";
import test from "node:test";
import { parseGitHubPrSnapshot } from "#shared/code-hosting/index.ts";
import {
  buildUnblockPrompt,
  evaluateAutoResolvableThreads,
  evaluateUnblockEligibility,
  normalizeFailingChecks,
  parseLatestUnblockMarker,
  renderUnblockStatusComment,
  validateResolvedThreads,
} from "./index.ts";

test("unblock eligibility respects human holds, attempt caps, and mode routing", () => {
  const snapshot = parseGitHubPrSnapshot({
    number: 301,
    headSha: "112233445566",
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    checks: [{ name: "unit-tests", kind: "check", state: "FAILURE" }],
    unresolvedThreads: [],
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
});

test("failing check normalizer applies D4 log elision and builds CQS-clean prompt", () => {
  const snapshot = parseGitHubPrSnapshot({
    number: 301,
    headSha: "112233445566",
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: null,
    checks: [{ name: "ci", kind: "check", state: "FAILURE" }],
    unresolvedThreads: [],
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
