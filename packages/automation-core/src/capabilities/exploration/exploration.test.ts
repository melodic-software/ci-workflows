import assert from "node:assert/strict";
import test from "node:test";

import { asWorkItemId } from "#shared/kernel/index.ts";

import {
  evaluateDeterministicExistingFixPrecheck,
  evaluateExistingFixPivot,
  planExplorationScope,
  renderExplorationComment,
} from "./index.ts";

test("exploration deterministic precheck detects candidate default-branch fixes", () => {
  const workItemId = asWorkItemId("1456");
  const matched = evaluateDeterministicExistingFixPrecheck({
    workItemId,
    candidatePaths: ["src/a.ts"],
    recentDefaultBranchCommits: [
      {
        sha: "1234567",
        message: "fix: resolve #1456 race",
        changedPaths: ["src/a.ts"],
      },
    ],
  });
  assert.equal(matched.status, "candidate-existing-fix");
  assert.equal(matched.requiresVerificationRun, true);
  assert.equal(matched.matchingCommits.length, 1);

  const missed = evaluateDeterministicExistingFixPrecheck({
    workItemId,
    candidatePaths: ["src/other.ts"],
    recentDefaultBranchCommits: [
      {
        sha: "abcdef0",
        message: "chore: format readme",
        changedPaths: ["README.md"],
      },
    ],
  });
  assert.equal(missed.status, "no-match");
});

test("existing fix pivot requires proof command exit 0 and enforces single-owner scope", () => {
  const workItemId = asWorkItemId("GH-42");
  const verified = evaluateExistingFixPivot({
    workItemId,
    existingFixVerified: true,
    proofCommand: "npm test",
    proofExitCode: 0,
    disclosedLimits: ["No live external webhook test"],
  });
  assert.equal(verified.pivotToClose, true);
  assert.equal(verified.nextCapability, "work-triage");
  assert.equal(verified.ownerCapability, "exploration");

  const unverified = evaluateExistingFixPivot(
    {
      workItemId,
      existingFixVerified: true,
      proofCommand: "npm test",
      proofExitCode: 1,
    },
    true,
  );
  assert.equal(unverified.pivotToClose, false);
  assert.equal(unverified.nextCapability, "research");

  const scope = planExplorationScope({
    workItemId,
    targetPaths: ["src/runtime.ts"],
  });
  assert.equal(scope.ownerCapability, "exploration");

  const comment = renderExplorationComment({
    workItemId,
    outcome: "already-fixed",
    sha: "abcdef123456",
    summary: "Verified existing fix on main",
    findings: ["Test suite passes on HEAD"],
  });
  assert.match(comment, /^<!-- automation-exploration -->/m);
  assert.match(comment, /<details>/);
});
