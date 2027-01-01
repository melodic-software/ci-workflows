import assert from "node:assert/strict";
import test from "node:test";

import { asWorkItemId } from "#shared/kernel/index.ts";

import {
  evaluateDeterministicExistingFixPrecheck,
  evaluateExistingFixPivot,
  planExplorationScope,
} from "./index.ts";

test("a merged pull request that GitHub links to the item is a possible existing fix", () => {
  const mergedPullRequests = [{ number: 40, mergeCommitSha: "1234567" }];
  const matched = evaluateDeterministicExistingFixPrecheck(mergedPullRequests);
  assert.equal(matched.status, "candidate-existing-fix");
  assert.equal(matched.requiresVerificationRun, true);
  assert.deepEqual(matched.mergedPullRequests, mergedPullRequests);

  assert.equal(evaluateDeterministicExistingFixPrecheck([]).status, "no-match");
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
    { workItemId, existingFixVerified: true, proofCommand: "npm test", proofExitCode: 1 },
    true,
  );
  assert.equal(unverified.pivotToClose, false);
  assert.equal(unverified.nextCapability, "research");

  const scope = planExplorationScope({ workItemId, targetPaths: ["src/runtime.ts"] });
  assert.equal(scope.ownerCapability, "exploration");
});
