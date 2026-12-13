import assert from "node:assert/strict";
import test from "node:test";
import { parseGitHubPrSnapshot } from "#shared/code-hosting/index.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import {
  buildEnableAutoMergeMutationSpec,
  buildResolveThreadMutationSpec,
  classifyDependabotPr,
  evaluateAutoMergeEligibility,
  triageBotThreads,
} from "./index.ts";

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
  const triage = triageBotThreads([
    {
      id: "t1",
      resolved: false,
      outdated: true,
      authorLogin: "chatgpt-codex-connector[bot]",
    },
    {
      id: "t2",
      resolved: false,
      outdated: false,
      authorLogin: "chatgpt-codex-connector[bot]",
    },
    { id: "t3", resolved: false, outdated: true, authorLogin: "alice" },
  ]);
  assert.deepEqual(triage.autoResolvableBotThreadIds, ["t1"]);
  assert.deepEqual(triage.activeBotThreadIds, ["t2"]);
  assert.deepEqual(triage.humanOpenThreadIds, ["t3"]);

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

  const spec = buildEnableAutoMergeMutationSpec("PR_kwDO123", "REBASE");
  assert.match(spec.query, /enablePullRequestAutoMerge/);
  assert.equal(spec.variables.mergeMethod, "REBASE");
  assert.match(
    buildResolveThreadMutationSpec("t1").query,
    /resolveReviewThread/,
  );
});
