import assert from "node:assert/strict";
import test from "node:test";

import { parseGitHubPrSnapshot } from "#shared/code-hosting/index.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";

import {
  type BotReviewThread,
  classifyDependabotPr,
  evaluateAutoMergeEligibility,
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

test("bot thread triage and auto-merge eligibility validate all PR gates cleanly", () => {
  const codex = { __typename: "Bot", login: "chatgpt-codex-connector" };
  const person = { __typename: "User", login: "alice" };
  const thread = (
    id: string,
    authors: readonly (typeof codex | null)[],
    overrides: Partial<BotReviewThread> = {},
  ): BotReviewThread => ({
    id,
    isResolved: false,
    isOutdated: true,
    resolvedBy: null,
    comments: {
      totalCount: authors.length,
      nodes: authors.map((author) => ({
        author,
        body: "![P2 Badge](https://example.test/P2) Check the null case",
        lastEditedAt: null,
        editor: null,
        userContentEdits: null,
      })),
    },
    ...overrides,
  });
  const triage = triageBotThreads([
    thread("t1", [codex, codex]),
    thread("t2", [codex], { isOutdated: false }),
    thread("t3", [codex, person]),
    thread("t4", [codex, null]),
    thread("t5", []),
    thread("t6", [codex], { isResolved: true }),
    thread("t7", [codex], { resolvedBy: { login: "alice" } }),
  ]);
  assert.deepEqual(triage.autoResolvableBotThreadIds, ["t1"]);
  assert.deepEqual(triage.activeBotThreadIds, ["t2", "t7"]);
  assert.deepEqual(triage.humanOpenThreadIds, ["t3", "t4", "t5"]);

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
