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

const PULL_REQUEST = { repository: "acme/app", prNumber: 7 } as const;
const NOT_VISIBLE = { status: "none", approvedIn: "", missingPictures: [] } as const;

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
    maxFilesListed: 1,
  });

  assert.equal(ctx.prTitle, "refactor: format quota label");
  assert.equal(ctx.files.length, 1);
  assert.equal(ctx.filesOmitted, 1);
  assert.deepEqual(ctx.deterministicPreFilter.signalIds, ["billing"]);
});

test("validateSemanticClassifierOutput and evaluateSemanticClassifierGate enforce SHA binding, advisory vs enforcing, and policySelfEdit", () => {
  const mismatch = validateSemanticClassifierOutput({
    ...PULL_REQUEST,
    expectedHeadSha: HEAD_SHA,
    raw: {
      head_sha: PRIOR_SHA,
      humanReviewRequired: false,
      axis: "none",
      confidence: 0.95,
      scopeDeltaChanged: false,
      visibleChange: NOT_VISIBLE,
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
    visibleChange: NOT_VISIBLE,
    rationale: "Widens OIDC token broker permissions",
    evidencePaths: ["src/broker/auth.ts"],
  };

  const advisoryOutcome = evaluateSemanticClassifierGate({
    ...PULL_REQUEST,
    mode: "advisory",
    expectedHeadSha: HEAD_SHA,
    rawOutput: validHighRisk,
  });
  assert.equal(advisoryOutcome.status, "advisory-hold");
  assert.equal(advisoryOutcome.humanReviewRequired, true);

  const enforcingOutcome = evaluateSemanticClassifierGate({
    ...PULL_REQUEST,
    mode: "enforcing",
    expectedHeadSha: HEAD_SHA,
    rawOutput: validHighRisk,
  });
  assert.equal(enforcingOutcome.status, "hold");
});

test("a change of a review rule is held by its meaning, not by its path", () => {
  const judge = (
    verdict: Record<string, unknown>,
    policySelfEdit = true,
    mode: SemanticClassifierMode = "enforcing",
    confidenceThreshold?: number,
  ) =>
    evaluateSemanticClassifierGate({
      ...PULL_REQUEST,
      mode,
      expectedHeadSha: HEAD_SHA,
      policySelfEdit,
      confidenceThreshold,
      rawOutput: {
        head_sha: HEAD_SHA,
        scopeDeltaChanged: true,
        visibleChange: NOT_VISIBLE,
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

const judgeVisible = (
  visibleChange: unknown,
  verdict: Record<string, unknown> = {},
  pullRequest: { readonly repository: string; readonly prNumber: number } = PULL_REQUEST,
) =>
  evaluateSemanticClassifierGate({
    ...pullRequest,
    mode: "enforcing",
    expectedHeadSha: HEAD_SHA,
    rawOutput: {
      head_sha: HEAD_SHA,
      humanReviewRequired: false,
      axis: "none",
      confidence: 0.1,
      scopeDeltaChanged: true,
      visibleChange,
      rationale: "The menu shows a new line.",
      evidencePaths: [],
      ...verdict,
    },
  });

test("a visible change is held at any confidence and names the missing pictures", () => {
  const menu = { approvedIn: "", missingPictures: ["the label menu", "the issue form"] };
  const isNew = judgeVisible({ ...menu, status: "new" });
  assert.equal(isNew.status, "hold");
  assert.equal(isNew.humanReviewRequired, true);
  assert.equal(
    isNew.reason,
    "visible change that the owner has not approved: The menu shows a new line. Missing pictures: the label menu; the issue form",
  );
  const unsure = judgeVisible({ ...menu, status: "unsure", missingPictures: [] });
  assert.equal(unsure.status, "hold");
  assert.match(
    unsure.reason,
    /^possibly visible change, the check is not sure: .* No picture is missing$/u,
  );
});

test("a risk below the limit does not hide a visible change, and both reasons are named", () => {
  const visible = { status: "new", approvedIn: "", missingPictures: [] };
  const risk = { humanReviewRequired: true, axis: "intent-change" };
  const unsureRisk = judgeVisible(visible, { ...risk, confidence: 0.68 });
  assert.equal(unsureRisk.status, "hold");
  assert.doesNotMatch(unsureRisk.reason, /intent-change/u);
  const sureRisk = judgeVisible(visible, { ...risk, confidence: 0.9 });
  assert.match(sureRisk.reason, /flagged intent-change .* \| visible change/u);
});

test("a look that the owner approved before is not held again, and the approval needs its place", () => {
  const approved = { status: "approved", missingPictures: [] };
  for (const place of ["issues/12#issuecomment-34", "pull/56"]) {
    const approvedIn = `https://github.com/acme/app/${place}`;
    const outcome = judgeVisible({ ...approved, approvedIn });
    assert.equal(outcome.status, "pass", place);
    assert.equal(outcome.approvedLook, approvedIn);
    const heldForRisk = judgeVisible(
      { ...approved, approvedIn },
      { humanReviewRequired: true, axis: "intent-change", confidence: 0.9 },
    );
    assert.equal(heldForRisk.status, "hold");
    assert.equal(heldForRisk.approvedLook, approvedIn);
  }
  for (const approvedIn of [" ", "the owner said yes", "https://example.com/acme/app/issues/1"]) {
    const unproven = judgeVisible({ ...approved, approvedIn });
    assert.equal(unproven.status, "hold", approvedIn);
    assert.match(unproven.reason, /approvedIn must be the GitHub address where the owner/u);
  }
});

test("an address that cannot be an approval by the owner holds the pull request and says why", () => {
  const judge = (place: string, pullRequest?: Parameters<typeof judgeVisible>[2]) =>
    judgeVisible(
      { status: "approved", approvedIn: `https://github.com/${place}`, missingPictures: [] },
      {},
      pullRequest,
    );
  for (const [reason, places] of [
    [
      /repository of another owner/u,
      ["other/app/issues/12", "acme-two/app/pull/56#issuecomment-1"],
    ],
    [
      /address of this pull request/u,
      [
        "acme/app/pull/7",
        "acme/app/pull/7#issuecomment-1",
        "acme/app/issues/7",
        "Acme/App/pull/07",
      ],
    ],
  ] as const) {
    for (const place of places) {
      const held = judge(place);
      assert.equal(held.status, "hold", place);
      assert.equal(held.approvedLook, undefined, place);
      assert.match(held.reason, /fail-closed: visibleChange\.approvedIn/u, place);
      assert.match(held.reason, reason, place);
    }
  }
  for (const place of ["acme/app/pull/70", "acme/prototype/pull/7", "ACME/app/issues/12"]) {
    assert.equal(judge(place).status, "pass", place);
  }
  for (const unknown of [
    { repository: "", prNumber: 7 },
    { repository: "acme", prNumber: 7 },
    { repository: "acme/app", prNumber: 0 },
    { repository: "acme/app", prNumber: Number.NaN },
  ]) {
    const held = judge("acme/app/issues/12", unknown);
    assert.equal(held.status, "hold", JSON.stringify(unknown));
    assert.match(held.reason, /cannot be checked/u);
  }
});

test("a change without a visible effect is not held, and a missing or wrong answer is", () => {
  assert.equal(judgeVisible(NOT_VISIBLE).status, "pass");
  for (const answer of [undefined, { status: "maybe" }, { status: "new", approvedIn: "" }]) {
    const held = judgeVisible(answer);
    assert.equal(held.status, "hold");
    assert.match(held.reason, /fail-closed: .*visibleChange/u);
  }
});

test("evaluateScopeDeltaCarryForward preserves approval only in enforcing mode with matching SHA, same merge-base, and no scope delta", () => {
  const cleanVerdict = {
    head_sha: HEAD_SHA,
    humanReviewRequired: false,
    axis: "none" as const,
    confidence: 0.95,
    scopeDeltaChanged: false,
    visibleChange: { status: "none" } as const,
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

  const newLook = evaluateScopeDeltaCarryForward({
    ...enforcingInput,
    classifierVerdict: { ...cleanVerdict, visibleChange: { status: "new", missingPictures: [] } },
  });
  assert.equal(newLook.canPreserveApproval, false);
  assert.match(newLook.reason, /visible change/u);
});
