import assert from "node:assert/strict";
import test from "node:test";

import type { MergeRiskAssessment, SemanticClassifierMode } from "#shared/kernel/index.ts";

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

  const byDefault = shouldRunSemanticClassifier({
    deterministicAssessment: SAMPLE_ASSESSMENT,
    policySelfEdit: false,
  });
  assert.equal(byDefault.run, true);
  assert.equal(byDefault.effectiveMode, "enforcing");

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

  for (const config of [
    { mode: "off", enabled: false },
    { enabled: false },
    { mode: "advisory" },
  ] as const) {
    const selfEdit = { config, deterministicAssessment: SAMPLE_ASSESSMENT, policySelfEdit: true };
    const { run, effectiveMode } = shouldRunSemanticClassifier(selfEdit);
    assert.deepEqual({ run, effectiveMode }, { run: true, effectiveMode: "enforcing" });
    assert.equal(shouldRunSemanticClassifier({ ...selfEdit, allAiDisabled: true }).run, false);
  }
});

test("buildSemanticClassifierContext caps listed files and preserves deterministic pre-filter metadata", () => {
  const ctx = buildSemanticClassifierContext({
    headSha: HEAD_SHA,
    baseRef: "main",
    prNumber: 42,
    prTitle: "\u200B refactor: \u202Eformat quota label",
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

  assert.equal(ctx.prTitle, "refactor: format quota label");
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
    rawOutput: { ...validHighRisk, breakGlassApproved: true },
    policySelfEdit: true,
    breakGlassEligible: true,
  });
  assert.equal(selfEditBlocksBreakGlass.status, "hold");
  assert.equal(selfEditBlocksBreakGlass.breakGlassApplied, false);
});

test("a change of a review rule is held by its meaning, not by its path", () => {
  const judge = (
    verdict: Record<string, unknown>,
    policySelfEdit = true,
    mode: SemanticClassifierMode = "enforcing",
    confidenceThreshold?: number,
  ) =>
    evaluateSemanticClassifierGate({
      mode,
      expectedHeadSha: HEAD_SHA,
      policySelfEdit,
      confidenceThreshold,
      rawOutput: {
        head_sha: HEAD_SHA,
        scopeDeltaChanged: true,
        breakGlassApproved: false,
        evidencePaths: ["docs/review/policy.md"],
        ...verdict,
      },
    });

  const harmless = {
    humanReviewRequired: false,
    axis: "none",
    confidence: 0.9,
    rationale: "Only the target of one link changes",
  };
  const link = judge(harmless);
  assert.equal(link.status, "pass");
  assert.equal(link.humanReviewRequired, false);
  assert.equal(link.policySelfEdit, true);

  const looser = {
    humanReviewRequired: true,
    axis: "security-critical",
    confidence: 0.4,
    rationale: "Drops the rule that a token broker change waits for the owner",
  };
  const held = judge(looser);
  assert.equal(held.status, "hold");
  assert.match(held.reason, /Drops the rule/u);
  assert.equal(judge(looser, false).status, "pass");

  for (const inDoubt of [{ confidence: 0.69 }, { axis: "security-critical" }]) {
    const doubtful = judge({ ...harmless, ...inDoubt });
    assert.equal(doubtful.status, "hold");
    assert.equal(doubtful.humanReviewRequired, true);
    assert.match(doubtful.reason, /not sure.*Only the target/u);
    assert.equal(judge({ ...harmless, ...inDoubt }, false).status, "pass");
  }

  const unsure = { ...harmless, confidence: 0.4 };
  assert.equal(judge(unsure, true, "enforcing", 0).status, "hold");
  assert.equal(judge({ ...looser, confidence: 0.1 }, false, "enforcing", 0).status, "hold");
  assert.equal(judge(harmless, true, "enforcing", 0.95).status, "hold");

  assert.equal(judge({}).status, "hold");
  for (const mode of ["off", "advisory"] as const) {
    assert.equal(judge(looser, true, mode).status, "hold");
    assert.equal(judge({}, true, mode).status, "hold");
    assert.equal(judge(harmless, true, mode).status, "pass");
  }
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

  const enforcingInput = {
    mode: "enforcing" as const,
    allowScopeDeltaCarryForward: true,
    priorApprovalSha: PRIOR_SHA,
    currentHeadSha: HEAD_SHA,
    priorMergeBase: BASE_SHA,
    currentMergeBase: BASE_SHA,
    policySelfEdit: false,
    classifierVerdict: cleanVerdict,
  };

  const advisory = evaluateScopeDeltaCarryForward({ ...enforcingInput, mode: "advisory" });
  assert.equal(advisory.canPreserveApproval, false);
  assert.equal(advisory.wouldPreserveApproval, true);

  const enforcing = evaluateScopeDeltaCarryForward(enforcingInput);
  assert.equal(enforcing.canPreserveApproval, true);
  assert.equal(enforcing.originApprovalSha, PRIOR_SHA);

  const changedScope = evaluateScopeDeltaCarryForward({
    ...enforcingInput,
    classifierVerdict: { ...cleanVerdict, scopeDeltaChanged: true, axis: "intent-change" },
  });
  assert.equal(changedScope.canPreserveApproval, false);
});
