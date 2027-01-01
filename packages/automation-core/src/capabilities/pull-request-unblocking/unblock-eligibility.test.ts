import assert from "node:assert/strict";
import test from "node:test";

import { buildUnblockPrompt, evaluateUnblockEligibility, normalizeFailingChecks } from "./index.ts";
import { openSnapshot } from "./pull-request-unblocking.fixture.ts";

test("evaluateUnblockEligibility admits BEHIND PRs only when syncStaleBase is enabled and preserves merge_group source in prompt", () => {
  const cleanSnapshot = openSnapshot({ number: 302, headSha: "112233445566", checks: [] });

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
    [{ name: "Queue Check", kind: "check", state: "FAILURE", source: "merge_group" }],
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

test("buildUnblockPrompt keeps the notes when long check logs are cut", () => {
  const { promptText, truncated } = buildUnblockPrompt({
    snapshot: openSnapshot({ number: 302, headSha: "112233445566", checks: [] }),
    targetMode: "fix-checks",
    failingChecks: normalizeFailingChecks(
      [{ name: "Queue Check", kind: "check", state: "FAILURE", source: "merge_group" }],
      {
        "Queue Check": Array.from({ length: 40 }, (_, i) => `##[error]case ${i} failed`).join("\n"),
      },
    ),
    extraContext: "Triggered from a merge_group failure.",
    maxBytes: 600,
  });
  assert.equal(truncated, true);
  assert.match(promptText, /## Notes\nTriggered from a merge_group failure\./u);
});

test("evaluateUnblockEligibility leaves standards-sync PRs alone, also when started by hand", () => {
  const evaluate = (authorLogin: string, headRef: string) =>
    evaluateUnblockEligibility({
      snapshot: openSnapshot({
        number: 448,
        headSha: "445566778899",
        checks: [{ name: "Run Checks", kind: "check", state: "FAILURE" }],
      }),
      labels: [],
      authorLogin,
      headRef,
      isBotAuthor: true,
      attemptCount: 0,
      triggerEvent: "workflow_dispatch",
    });

  for (const login of ["melodic-standards-sync", "melodic-standards-sync[bot]"]) {
    const decision = evaluate(login, "chore/standards-sync");
    assert.equal(decision.eligible, false, login);
    assert.match(decision.reason, /melodic-software\/standards/u);
  }
  assert.equal(evaluate("melodic-standards-sync[bot]", "version-bump/ruff").eligible, true);
  assert.equal(evaluate("maintainer", "chore/standards-sync").eligible, true);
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
