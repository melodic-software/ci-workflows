import assert from "node:assert/strict";
import test from "node:test";
import type { MergeRiskAssessment } from "#shared/kernel/index.ts";
import {
  buildSemanticClassifierContext,
  evaluateScopeDeltaCarryForward,
  evaluateSemanticClassifierGate,
  shouldRunSemanticClassifier,
  validateSemanticClassifierOutput,
} from "./index.ts";

const HEAD_SHA = "a".repeat(40);
const PRIOR_SHA = "b".repeat(40);
const BASE_SHA = "c".repeat(40);

const SAMPLE_ASSESSMENT: MergeRiskAssessment = {
  score: 30,
  tier: "medium",
  signals: [
    {
      id: "billing",
      weight: 30,
      reason: "touches quota path",
      matchedPaths: ["src/quota/format.ts"],
    },
  ],
  escalateToLlm: true,
  escalationReasons: ["matched escalateOn rule 'billing'"],
  filesAnalyzed: 1,
  totalChangedLines: 12,
  truncated: false,
};

test("shouldRunSemanticClassifier respects off/advisory/enforcing, Dependabot auto-skip, and policySelfEdit", () => {
  const off = shouldRunSemanticClassifier({
    config: { mode: "off", enabled: false },
    deterministicAssessment: SAMPLE_ASSESSMENT,
    policySelfEdit: false,
  });
  assert.equal(off.run, false);
  assert.equal(off.effectiveMode, "off");

  const advisory = shouldRunSemanticClassifier({
    deterministicAssessment: SAMPLE_ASSESSMENT,
    policySelfEdit: false,
  });
  assert.equal(advisory.run, true);
  assert.equal(advisory.effectiveMode, "advisory");

  const depSkip = shouldRunSemanticClassifier({
    config: { mode: "enforcing", enabled: true },
    deterministicAssessment: SAMPLE_ASSESSMENT,
    policySelfEdit: false,
    isDependabotAutoSkip: true,
  });
  assert.equal(depSkip.run, false);

  const depSelfEdit = shouldRunSemanticClassifier({
    config: { mode: "enforcing", enabled: true },
    deterministicAssessment: SAMPLE_ASSESSMENT,
    policySelfEdit: true,
    isDependabotAutoSkip: true,
  });
  assert.equal(depSelfEdit.run, true);
});

test("buildSemanticClassifierContext caps listed files and preserves deterministic pre-filter metadata", () => {
  const ctx = buildSemanticClassifierContext({
    headSha: HEAD_SHA,
    baseRef: "main",
    prNumber: 42,
    prTitle: "refactor: format quota label",
    deterministicAssessment: SAMPLE_ASSESSMENT,
    files: [
      {
        filename: "src/quota/format.ts",
        status: "modified",
        additions: 6,
        deletions: 6,
        changes: 12,
      },
      {
        filename: "src/quota/format.test.ts",
        status: "modified",
        additions: 10,
        deletions: 0,
        changes: 10,
      },
    ],
    policySelfEdit: false,
    breakGlassEligible: false,
    maxFilesListed: 1,
  });

  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.filesOmitted, 1);
  assert.deepEqual(ctx.deterministicPreFilter.signalIds, ["billing"]);
});

test("validateSemanticClassifierOutput and evaluateSemanticClassifierGate enforce SHA binding, advisory vs enforcing, policySelfEdit, and break-glass", () => {
  const mismatch = validateSemanticClassifierOutput({
    expectedHeadSha: HEAD_SHA,
    raw: {
      head_sha: PRIOR_SHA,
      humanReviewRequired: false,
      axis: "none",
      confidence: 0.95,
      scopeDeltaChanged: false,
      breakGlassApproved: false,
      rationale: "Benign comment fix",
      evidencePaths: [],
    },
  });
  assert.equal(mismatch.ok, false);

  const validHighRisk = {
    head_sha: HEAD_SHA,
    humanReviewRequired: true,
    axis: "security-critical" as const,
    confidence: 0.91,
    scopeDeltaChanged: true,
    breakGlassApproved: false,
    rationale: "Widens OIDC token broker permissions",
    evidencePaths: ["src/broker/auth.ts"],
  };

  const advisoryOutcome = evaluateSemanticClassifierGate({
    mode: "advisory",
    expectedHeadSha: HEAD_SHA,
    rawOutput: validHighRisk,
  });
  assert.equal(advisoryOutcome.status, "advisory-hold");
  assert.equal(advisoryOutcome.humanReviewRequired, true);

  const enforcingOutcome = evaluateSemanticClassifierGate({
    mode: "enforcing",
    expectedHeadSha: HEAD_SHA,
    rawOutput: validHighRisk,
  });
  assert.equal(enforcingOutcome.status, "hold");

  const breakGlassPass = evaluateSemanticClassifierGate({
    mode: "enforcing",
    expectedHeadSha: HEAD_SHA,
    rawOutput: { ...validHighRisk, breakGlassApproved: true },
    breakGlassEligible: true,
    policySelfEdit: false,
  });
  assert.equal(breakGlassPass.status, "pass");
  assert.equal(breakGlassPass.breakGlassApplied, true);

  const selfEditBlocksBreakGlass = evaluateSemanticClassifierGate({
    mode: "enforcing",
    expectedHeadSha: HEAD_SHA,
    rawOutput: {
      head_sha: HEAD_SHA,
      humanReviewRequired: false,
      axis: "none",
      confidence: 0.99,
      scopeDeltaChanged: false,
      breakGlassApproved: true,
      rationale: "Claimed benign",
      evidencePaths: ["docs/review/policy.md"],
    },
    policySelfEdit: true,
    breakGlassEligible: true,
  });
  assert.equal(selfEditBlocksBreakGlass.status, "hold");
  assert.equal(selfEditBlocksBreakGlass.breakGlassApplied, false);
});

test("evaluateScopeDeltaCarryForward preserves approval only in enforcing mode with matching SHA, same merge-base, and no scope delta", () => {
  const cleanVerdict = {
    head_sha: HEAD_SHA,
    humanReviewRequired: false,
    axis: "none" as const,
    confidence: 0.95,
    scopeDeltaChanged: false,
    breakGlassApproved: false,
    rationale: "Formatting tweak addressing review comment",
    evidencePaths: ["src/a.ts"],
  };

  const advisory = evaluateScopeDeltaCarryForward({
    mode: "advisory",
    allowScopeDeltaCarryForward: true,
    priorApprovalSha: PRIOR_SHA,
    currentHeadSha: HEAD_SHA,
    priorMergeBase: BASE_SHA,
    currentMergeBase: BASE_SHA,
    policySelfEdit: false,
    classifierVerdict: cleanVerdict,
  });
  assert.equal(advisory.canPreserveApproval, false);
  assert.equal(advisory.wouldPreserveApproval, true);

  const enforcing = evaluateScopeDeltaCarryForward({
    mode: "enforcing",
    allowScopeDeltaCarryForward: true,
    priorApprovalSha: PRIOR_SHA,
    currentHeadSha: HEAD_SHA,
    priorMergeBase: BASE_SHA,
    currentMergeBase: BASE_SHA,
    policySelfEdit: false,
    classifierVerdict: cleanVerdict,
  });
  assert.equal(enforcing.canPreserveApproval, true);
  assert.equal(enforcing.originApprovalSha, PRIOR_SHA);

  const changedScope = evaluateScopeDeltaCarryForward({
    mode: "enforcing",
    allowScopeDeltaCarryForward: true,
    priorApprovalSha: PRIOR_SHA,
    currentHeadSha: HEAD_SHA,
    priorMergeBase: BASE_SHA,
    currentMergeBase: BASE_SHA,
    policySelfEdit: false,
    classifierVerdict: {
      ...cleanVerdict,
      scopeDeltaChanged: true,
      axis: "intent-change",
    },
  });
  assert.equal(changedScope.canPreserveApproval, false);
});
