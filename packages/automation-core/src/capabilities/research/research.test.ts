import assert from "node:assert/strict";
import test from "node:test";
import { asWorkItemId } from "#shared/kernel/index.ts";
import {
  planInvestigationCompensation,
  planInvestigationPhases,
  renderInvestigationComment,
} from "./index.ts";

test("research phase planning includes explicit spike phase for needsPrototype without duplicating exploration", () => {
  const plan = planInvestigationPhases({
    workItemId: asWorkItemId("GH-201"),
    explorationCompleted: true,
    needsPrototype: true,
  });
  assert.equal(plan.ownerCapability, "research");
  assert.equal(plan.branchName, "investigation/item-gh-201");
  assert.equal(plan.excludedExplorationWork, true);
  assert.equal(plan.needsPrototypeActionable, true);
  assert.ok(plan.phases.some((phase) => phase.id === "prototype-spike"));
});

test("research compensation cleans up created branches and emits lifecycle rollback", () => {
  const comp = planInvestigationCompensation({
    workItemId: asWorkItemId("201"),
    branchName: "investigation/item-201",
    completedPhases: ["problem-framing"],
    failureReason: "Spike test timed out",
    branchCreated: true,
    humanEscalationNeeded: true,
  });
  assert.equal(comp.safeToRetry, false);
  assert.equal(comp.steps[0]?.action, "delete-investigation-branch");
  assert.ok(
    comp.steps.some((step) => step.action === "apply-human-hold-label"),
  );

  const comment = renderInvestigationComment({
    workItemId: asWorkItemId("201"),
    outcome: "failed",
    branchName: "investigation/item-201",
    summary: "Compensation triggered",
    recommendations: ["Split task into smaller subtasks"],
  });
  assert.match(comment, /^<!-- automation-research -->/m);
  assert.match(comment, /<details open>/);
});
