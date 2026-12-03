import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DOSSIER_DISJOINT_PATHS,
  evaluateExistingFixPivot,
  planAtomicDossierPush,
  planDossierCompensation,
  planDossierPhases,
  transitionDossierLabels,
} from "./index.mjs";

test("planDossierPhases runs explore and research into disjoint paths, chains prototype after explore, and handles prune", () => {
  const all = planDossierPhases({
    commandLabel: "all",
    enabled: true,
    issueNumber: 42,
  });
  assert.equal(all.dossierBranch, "dossier/issue-42");
  assert.equal(all.runExplore, true);
  assert.equal(all.runResearch, true);
  assert.equal(all.runPrototype, true);
  assert.equal(all.chainPrototypeAfterExplore, true);
  assert.equal(all.runPrune, false);
  assert.deepEqual(all.disjointOutputs, {
    explore: DOSSIER_DISJOINT_PATHS.explore,
    research: DOSSIER_DISJOINT_PATHS.research,
    prototype: DOSSIER_DISJOINT_PATHS.prototype,
  });

  const exploreOnly = planDossierPhases({
    commandLabel: "needs-exploration",
    enabled: true,
    issueNumber: 42,
  });
  assert.equal(exploreOnly.runExplore, true);
  assert.equal(exploreOnly.runResearch, false);
  assert.equal(exploreOnly.chainPrototypeAfterExplore, false);

  const prune = planDossierPhases({
    commandLabel: "prune",
    enabled: true,
    issueNumber: 42,
  });
  assert.equal(prune.runPrune, true);
  assert.equal(prune.runExplore, false);
});

test("transitionDossierLabels, planAtomicDossierPush, and planDossierCompensation enforce Wave 3.2 semantics", () => {
  const transition = transitionDossierLabels({
    commandLabel: "needs-prototype",
    completedPhases: ["explore", "research", "prototype"],
    existingRepoLabels: ["explored", "researched", "prototyped"],
  });
  assert.deepEqual(transition.labelsToAdd, [
    "explored",
    "researched",
    "prototyped",
  ]);
  assert.deepEqual(transition.labelsToRemove, ["needs-prototype"]);

  const partial = transitionDossierLabels({
    commandLabel: "needs-prototype",
    completedPhases: ["explore"],
    existingRepoLabels: ["explored", "researched", "prototyped"],
  });
  assert.deepEqual(partial.labelsToAdd, ["explored"]);
  assert.deepEqual(partial.labelsToRemove, []);

  const failed = transitionDossierLabels({
    commandLabel: "needs-exploration",
    completedPhases: [],
    existingRepoLabels: ["explored"],
  });
  assert.deepEqual(failed.labelsToAdd, []);
  assert.deepEqual(failed.labelsToRemove, []);

  const retryPush = planAtomicDossierPush({
    dossierBranch: "dossier/issue-42",
    stagedPaths: ["dossier/explore.md"],
    attempt: 1,
    maxAttempts: 3,
    leaseConflict: true,
  });
  assert.equal(retryPush.action, "rebase-retry-lease");
  assert.equal(retryPush.shouldRetry, true);
  assert.equal(retryPush.pushStrategy, "force-with-lease");

  const exhaustedPush = planAtomicDossierPush({
    dossierBranch: "dossier/issue-42",
    stagedPaths: ["dossier/explore.md"],
    attempt: 3,
    maxAttempts: 3,
    leaseConflict: true,
  });
  assert.equal(exhaustedPush.action, "fail-closed");
  assert.equal(exhaustedPush.exhausted, true);

  const comp = planDossierCompensation({
    issueNumber: 42,
    dossierBranch: "dossier/issue-42",
    branchPushed: true,
    labelsAdded: ["explored"],
    labelsRemoved: ["needs-exploration"],
    trackerWriteError: "GitHub 502",
  });
  assert.equal(comp.compensationRequired, true);
  assert.deepEqual(comp.actions, [
    "revert-added-labels:explored",
    "restore-command-labels:needs-exploration",
    "mark-branch-reconcile-pending:dossier/issue-42",
  ]);
});

test("evaluateExistingFixPivot switches to verify-existing-fix on open non-bot PRs or merged commits", () => {
  const utilityBotOnly = evaluateExistingFixPivot({
    openPullRequests: [
      { number: 99, authorLogin: "dependabot[bot]", matchesIssue: true },
    ],
  });
  assert.equal(utilityBotOnly.shouldPivot, false);
  assert.equal(utilityBotOnly.mode, "author-fix");

  const openFix = evaluateExistingFixPivot({
    openPullRequests: [
      { number: 120, authorLogin: "alice", matchesIssue: true },
    ],
    mergedCommits: [
      {
        sha: "a".repeat(40),
        subject: "fix: already landed",
        matchesIssue: true,
      },
    ],
  });
  assert.equal(openFix.shouldPivot, true);
  assert.equal(openFix.mode, "verify-existing-fix");
  assert.equal(openFix.candidatePrNumber, 120);
  assert.equal(openFix.candidateCommitSha, "a".repeat(40));
});
