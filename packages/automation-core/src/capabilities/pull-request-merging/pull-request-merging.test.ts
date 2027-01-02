import assert from "node:assert/strict";
import test from "node:test";

import { parseGitHubPrSnapshot } from "#shared/code-hosting/index.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";

import {
  type BotReviewThread,
  classifyDependabotPr,
  evaluateAutoMergeEligibility,
  RATINGS_BELOW_CRITICAL,
  reasonToLeaveThreadOpen,
  triageBotThreads,
} from "./index.ts";

test("a review-only pattern covers scoped packages in any letter case", () => {
  const tierWith = (pattern: string) =>
    classifyDependabotPr(
      {
        authorLogin: "dependabot[bot]",
        dependencyName: "@Azure/identity",
        dependencyType: "direct:production",
        updateType: "version-update:semver-patch",
        changedPaths: ["package-lock.json"],
      },
      { ...DEFAULT_AUTOMATION_CONFIG.dependabot, reviewOnlyDependencies: [pattern] },
    ).reason;
  for (const pattern of ["*", "@azure/*", "@azure/identity"]) {
    assert.match(tierWith(pattern), /reviewOnlyDependencies/u);
  }
  for (const pattern of ["@azure/", "azure*", "@azure.identity"]) {
    assert.doesNotMatch(tierWith(pattern), /reviewOnlyDependencies/u);
  }
});

test("dependabot classifier separates safe bumps, review-only deps, major bumps, and protected paths", () => {
  const policy = {
    ...DEFAULT_AUTOMATION_CONFIG.dependabot,
    reviewOnlyDependencies: ["typescript"],
  };

  const patch = classifyDependabotPr(
    {
      authorLogin: "dependabot[bot]",
      dependencyName: "lodash",
      dependencyType: "direct:development",
      updateType: "version-update:semver-patch",
      changedPaths: ["package-lock.json"],
    },
    policy,
  );
  assert.equal(patch.tier, "auto-merge-candidate");

  const protectedPr = classifyDependabotPr(
    {
      authorLogin: "dependabot[bot]",
      dependencyName: "actions/checkout",
      dependencyType: "direct:development",
      updateType: "version-update:semver-minor",
      changedPaths: [".github/workflows/ci.yml"],
    },
    policy,
  );
  assert.equal(protectedPr.tier, "manual-review");

  const reviewOnly = classifyDependabotPr(
    {
      authorLogin: "dependabot[bot]",
      dependencyName: "TypeScript",
      dependencyType: "direct:development",
      updateType: "version-update:semver-patch",
      changedPaths: ["package.json"],
    },
    policy,
  );
  assert.equal(reviewOnly.tier, "review-required");
});

test("bot thread triage gives the reason for each thread it leaves open", () => {
  const codex = { __typename: "Bot", login: "chatgpt-codex-connector" };
  const person = { __typename: "User", login: "alice" };
  const thread = (
    id: string,
    authors: readonly (typeof codex | null)[],
    {
      rating = "P2",
      text = "Check the null case",
      ...overrides
    }: Partial<BotReviewThread> & { rating?: string; text?: string } = {},
  ): BotReviewThread => ({
    id,
    isResolved: false,
    isOutdated: true,
    resolvedBy: null,
    comments: {
      totalCount: authors.length,
      nodes: authors.map((author) => ({
        author,
        body: `![${rating} Badge](https://example.test/${rating}) ${text}`,
        lastEditedAt: null,
        editor: null,
        userContentEdits: null,
      })),
    },
    ...overrides,
  });
  const important = thread("t8", [codex], { rating: "P1" });
  const threads = [
    thread("t1", [codex, codex]),
    thread("t2", [codex], { isOutdated: false }),
    thread("t3", [codex, person]),
    thread("t4", [codex, null]),
    thread("t5", []),
    thread("t6", [codex], { isResolved: true }),
    thread("t7", [codex], { resolvedBy: { login: "alice" } }),
    important,
    thread("t9", [codex], { rating: "P0" }),
    thread("t10", [codex], { rating: "P4" }),
    thread("t11", [codex], { text: "Severity: P1" }),
  ];
  assert.deepEqual(triageBotThreads(threads), ["t1"]);
  const reason = (each: BotReviewThread, ratings: readonly string[]) =>
    reasonToLeaveThreadOpen(each, (login) => login === codex.login, ratings);
  assert.deepEqual(
    threads.map((each) => reason(each, ["p2"])),
    [
      "",
      "GitHub does not mark it outdated",
      "not every comment is by a configured reviewer bot",
      "not every comment is by a configured reviewer bot",
      "not all of its comments could be read",
      "it is already closed",
      "someone closed it before",
      "its finding asks for a verified fix",
      "it may be rated critical",
      "it has no rating below critical",
      "its finding asks for a verified fix",
    ],
  );
  for (const each of [important, ...threads.slice(-1)]) {
    assert.equal(reason(each, RATINGS_BELOW_CRITICAL), "");
  }
});

test("auto-merge eligibility accepts a pull request that passed every gate", () => {
  const cleanSnapshot = parseGitHubPrSnapshot({
    number: 42,
    headSha: "abcdef123456",
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    checks: [{ name: "ci", kind: "check", state: "SUCCESS" }],
    unresolvedThreads: [],
  });

  const ready = evaluateAutoMergeEligibility({
    snapshot: cleanSnapshot,
    cleanVerdictOnHeadSha: true,
  });
  assert.equal(ready.eligible, true);
  assert.equal(ready.mergeMethod, "SQUASH");
});
