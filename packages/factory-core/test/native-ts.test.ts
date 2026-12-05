import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { err, FAILURE_CLASSES, ok } from "../src/shared/result.ts";
import { sha256Hex } from "../src/shared/sha256.ts";
import {
  escapeMarkdownTableCell,
  renderStageStepSummary,
} from "../src/shared/step-summary-format.ts";
import { evaluateExistingFixPivot } from "../src/slices/dossier/verify-existing-fix.ts";
import {
  evaluateIntakeAdmission,
  filterAllowedTriageLabels,
} from "../src/slices/intake/intake-policy.ts";
import { allocateWipSlots } from "../src/slices/work/wip-slots.ts";

test("Node 24 native TypeScript strips types cleanly across shared and slice modules", () => {
  assert.equal(FAILURE_CLASSES.has("policy-denied"), true);

  const success = ok({ stage: "native-ts" });
  assert.equal(success.ok, true);
  assert.equal(success.value.stage, "native-ts");

  const failure = err({
    code: "policy-denied",
    message: "bad payload",
    retryable: false,
  });
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, "policy-denied");

  assert.equal(escapeMarkdownTableCell("a|b\nc"), "a\\|b c");

  const summary = renderStageStepSummary({
    stageId: "native-ts-check",
    status: "pass",
    summary: "Zero build step verified",
    metrics: { modules: 5 },
    findings: [],
  });
  assert.match(summary, /native-ts-check/u);
  assert.match(summary, /Zero build step verified/u);
});

test("Native TypeScript pure policy slices preserve deterministic contracts", () => {
  const allowed = filterAllowedTriageLabels(
    ["bug", "agent-ready", "work-class:bug", "area:ci"],
    {
      allowedLabels: ["bug", "area:ci", "agent-ready"],
      existingRepoLabels: ["bug", "area:ci", "agent-ready"],
    },
  );
  assert.deepEqual(allowed, ["bug", "area:ci"]);

  const admission = evaluateIntakeAdmission({
    title: "Fix flaky parser",
    body: "Deterministic bug fix",
    issueType: "Bug",
    labels: ["bug"],
    needsHuman: false,
    isHumanAuthor: true,
    conwipEnabled: true,
    readyQueueCount: 30,
    conwipHighWater: 25,
  });
  assert.equal(admission.admitted, true);
  assert.equal(admission.bypassedBackpressure, true);

  const slots = allocateWipSlots({
    candidates: [
      {
        number: 42,
        priority: "high",
        labels: [],
        isHumanAuthored: true,
        isMainRed: false,
        isChangelog: false,
        blockedByCount: 0,
      },
    ],
    activeWork: [],
    maxConcurrent: 2,
  });
  assert.equal(slots.assignments.length, 1);
  assert.equal(slots.assignments[0]?.slotId, "slot-1");

  const pivot = evaluateExistingFixPivot({
    openPullRequests: [{ number: 99, authorLogin: "teammate" }],
  });
  assert.equal(pivot.shouldPivot, true);
  assert.equal(pivot.mode, "verify-existing-fix");
  assert.equal(pivot.candidatePrNumber, 99);
});

test("Pure shared sha256Hex matches node:crypto SHA-256 bit-for-bit", () => {
  for (const sample of [
    "",
    "abc",
    "lane-outcome:123456:1",
    "factory-trace:pr:42:unicode-λ-🚀",
    "a".repeat(200),
  ]) {
    const expected = createHash("sha256").update(sample).digest("hex");
    assert.equal(sha256Hex(sample), expected);
  }
});
