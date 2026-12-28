import assert from "node:assert/strict";
import test from "node:test";

import { HOLD_PATH_FLOOR, reducePrPipelineVerdicts, scoreMergeRisk } from "./index.ts";

const HEAD_SHA = "a".repeat(40);

test("HOLD_PATH_FLOOR always escalates deterministic merge risk on every trust-root path", () => {
  assert.deepEqual(
    HOLD_PATH_FLOOR.map((entry) => entry.id),
    [
      "**/CODEOWNERS",
      "**/.gitmodules",
      "automation.json",
      ".github/workflows/**",
      "docs/review/**",
      "docs/conventions/pr-pipeline.yaml",
    ],
  );

  const samplePaths = [
    ".github/CODEOWNERS",
    "nested/CODEOWNERS",
    ".gitmodules",
    "automation.json",
    ".github/workflows/ci.yml",
    "docs/review/policy.md",
    "docs/conventions/pr-pipeline.yaml",
  ];

  for (const filePath of samplePaths) {
    const assessment = scoreMergeRisk({
      files: [{ filename: filePath, additions: 1, deletions: 0, changes: 1 }],
    });
    assert.equal(assessment.escalateToLlm, true, `expected escalation for ${filePath}`);
    assert.ok(
      assessment.escalationReasons.some((reason) => reason.includes("HOLD_PATH_FLOOR")),
      `expected HOLD_PATH_FLOOR reason for ${filePath}, got: ${assessment.escalationReasons.join("; ")}`,
    );
  }
});

test("reducePrPipelineVerdicts enforces real verifyHold when mergeRiskEscalated is true", () => {
  const reduced = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "1", partitionId: "p1" }],
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full",
          files_reviewed: ["automation.json"],
          findings: [],
        },
      },
    },
    securityVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full",
          files_reviewed: ["automation.json"],
          findings: [],
        },
      },
    },
    specResult: "skipped",
    mergeRiskEscalated: true,
    mergeRiskEscalationReasons: ["Changed path matches HOLD_PATH_FLOOR: automation.json"],
  });

  assert.equal(reduced.verifyHold, true);
  assert.equal(reduced.mergeRiskHold, true);
  assert.equal(reduced.pipelineOutcome, "hold");
  assert.equal(reduced.shouldSetFailed, true);
  assert.ok(
    reduced.holdReasons.some((reason) => reason.includes("HOLD_PATH_FLOOR")),
    `expected holdReasons to cite HOLD_PATH_FLOOR, got: ${reduced.holdReasons.join("; ")}`,
  );
});

test("HOLD_PATH_FLOOR catches renames out of protected paths while ignoring unchanged copy sources", () => {
  const renamedPaths = [
    ".github/CODEOWNERS",
    ".gitmodules",
    "automation.json",
    ".github/workflows/gate.yml",
    "docs/review/policy.md",
    "docs/conventions/pr-pipeline.yaml",
  ];

  for (const oldPath of renamedPaths) {
    const assessment = scoreMergeRisk({
      files: [
        {
          filename: "docs/old.txt",
          oldFilename: oldPath,
          status: "R100",
          additions: 0,
          deletions: 0,
          changes: 0,
        },
      ],
    });
    assert.equal(assessment.escalateToLlm, true, `expected rename escalation for ${oldPath}`);
    assert.ok(
      assessment.escalationReasons.some((reason) => reason.includes("HOLD_PATH_FLOOR")),
      `expected HOLD_PATH_FLOOR reason for renamed ${oldPath}`,
    );
  }

  const copied = scoreMergeRisk({
    files: [
      {
        filename: "docs/example.txt",
        oldFilename: ".github/workflows/gate.yml",
        status: "C100",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ],
  });
  assert.equal(copied.escalateToLlm, false);
});

test("mergeRiskEnabled false skips escalateOn and score holds while preserving HOLD_PATH_FLOOR", () => {
  const nonFloor = scoreMergeRisk({
    files: [{ filename: "src/auth/token.ts", additions: 5, deletions: 1, changes: 6 }],
    mergeRiskEnabled: false,
  });
  assert.equal(nonFloor.escalateToLlm, false);

  const floor = scoreMergeRisk({
    files: [{ filename: "automation.json", additions: 1, deletions: 0, changes: 1 }],
    mergeRiskEnabled: false,
  });
  assert.equal(floor.escalateToLlm, true);
  assert.ok(floor.escalationReasons.some((reason) => reason.includes("HOLD_PATH_FLOOR")));
});

test("clean verified Dependabot review-tier PRs are exempt from merge-risk hold while unverified commits or findings still block", () => {
  const baseDependabot = {
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    dependabotTier: "manual-review",
    dependabotCommitsVerified: true,
    partitions: [{ id: "1", partitionId: "p1" }],
    expectedCoverageMode: "full" as const,
    codeVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full" as const,
          files_reviewed: [".github/workflows/ci.yml"],
          findings: [],
        },
      },
    },
    securityVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full" as const,
          files_reviewed: [".github/workflows/ci.yml"],
          findings: [],
        },
      },
    },
    specResult: "skipped",
    mergeRiskEscalated: true,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/ci.yml)"],
  };

  const cleanDependabot = reducePrPipelineVerdicts(baseDependabot);
  assert.equal(cleanDependabot.verifyHold, false);
  assert.equal(cleanDependabot.mergeRiskHold, false);
  assert.equal(cleanDependabot.pipelineOutcome, "pass");

  const foreignCommit = reducePrPipelineVerdicts({
    ...baseDependabot,
    dependabotCommitsVerified: false,
  });
  assert.equal(foreignCommit.verifyHold, true);
  assert.equal(foreignCommit.mergeRiskHold, true);
  assert.equal(foreignCommit.pipelineOutcome, "hold");

  const withFinding = reducePrPipelineVerdicts({
    ...baseDependabot,
    codeVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full",
          files_reviewed: [".github/workflows/ci.yml"],
          findings: [
            {
              path: ".github/workflows/ci.yml",
              line: 10,
              severity: "warning",
              message: "major bump review note",
            },
          ],
        },
      },
    },
  });
  assert.equal(withFinding.verifyHold, true);
  assert.equal(withFinding.mergeRiskHold, true);
  assert.equal(withFinding.pipelineOutcome, "hold");

  const codexWithFindings = reducePrPipelineVerdicts({
    ...baseDependabot,
    codeVerdictsByPartition: { p1: null },
    codexFallback: {
      comments: [
        {
          id: 1,
          body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${HEAD_SHA}","status":"completed","has_any_findings":true,"has_unresolved_findings":false}} -->`,
          created_at: "2026-01-01T00:00:00Z",
          user: { id: 199175422, login: "chatgpt-codex-connector[bot]" },
        },
      ],
      expectedBotUserId: 199175422,
      expectedBotLogin: "chatgpt-codex-connector[bot]",
      codeClaudeDisabled: true,
      securityClaudeDisabled: false,
      codeLegOutcomes: [],
      securityLegOutcomes: [],
    },
  });
  assert.equal(codexWithFindings.codeFindingsCount, null);
  assert.equal(codexWithFindings.verifyHold, true);
  assert.equal(codexWithFindings.mergeRiskHold, true);
  assert.equal(codexWithFindings.pipelineOutcome, "hold");
});

const basePass = {
  headSha: HEAD_SHA,
  ctxResult: "success",
  stage: "all",
  runCodeReview: true,
  runSecurityReview: true,
  runSpecVerify: false,
  specEnabled: false,
  specSkip: true,
  partitions: [{ id: "1", partitionId: "p1" }],
  expectedCoverageMode: "full" as const,
  codeVerdictsByPartition: {
    p1: {
      data: {
        verdict: "pass",
        head_sha: HEAD_SHA,
        coverage_mode: "full" as const,
        files_reviewed: ["src/quota-label.ts"],
        findings: [],
      },
    },
  },
  securityVerdictsByPartition: {
    p1: {
      data: {
        verdict: "pass",
        head_sha: HEAD_SHA,
        coverage_mode: "full" as const,
        files_reviewed: ["src/quota-label.ts"],
        findings: [],
      },
    },
  },
  specResult: "skipped",
  mergeRiskEscalated: true,
};

test("semantic merge-risk-classifier clean allow clears deterministic escalateOn billing while keeping HOLD_PATH_FLOOR and security non-overridable", () => {
  const cleanAllowOutcome = {
    mode: "enforcing" as const,
    status: "pass" as const,
    humanReviewRequired: false,
    axis: "none" as const,
    confidence: 0.94,
    scopeDeltaChanged: false,
    policySelfEdit: false,
    breakGlassApplied: false,
    reason: "Formatting change only; zero cloud, infrastructure, or cost impact",
  };

  const advisoryKeepsHold = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: { ...cleanAllowOutcome, mode: "advisory" },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(advisoryKeepsHold.mergeRiskHold, true);
  assert.equal(advisoryKeepsHold.verifyHold, true);
  assert.equal(advisoryKeepsHold.pipelineOutcome, "hold");
  assert.ok(
    advisoryKeepsHold.advisoryReasons.some((r) =>
      r.includes("until semanticClassifier.mode is enforcing"),
    ),
  );

  const clearedEnforcing = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(clearedEnforcing.mergeRiskHold, false);
  assert.equal(clearedEnforcing.verifyHold, false);
  assert.equal(clearedEnforcing.pipelineOutcome, "pass");
  assert.ok(
    clearedEnforcing.advisoryReasons.some((r) =>
      r.includes("cleared by enforcing semantic classifier"),
    ),
  );

  const hardIacNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["infra/main.tf"],
  });
  assert.equal(hardIacNeverCleared.mergeRiskHold, true);
  assert.equal(hardIacNeverCleared.pipelineOutcome, "hold");

  const missingChangedPathsFailsClosed = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: cleanAllowOutcome,
  });
  assert.equal(missingChangedPathsFailsClosed.mergeRiskHold, true);
  assert.equal(missingChangedPathsFailsClosed.pipelineOutcome, "hold");

  const pureRenameIntoHardIac = scoreMergeRisk({
    files: [
      {
        filename: "infra/gpu.tf",
        oldFilename: "x.txt",
        status: "R100",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ],
  });
  assert.ok(
    pureRenameIntoHardIac.escalationReasons.some((r) =>
      r.includes("matched hard-IaC billing path"),
    ),
  );
  const pureRenameIntoHeld = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: pureRenameIntoHardIac.escalationReasons,
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(pureRenameIntoHeld.mergeRiskHold, true);

  const renameOutOfHardIac = scoreMergeRisk({
    files: [
      {
        filename: "scripts/runner.yml",
        oldFilename: "terraform/runner.yml",
        status: "R100",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ],
  });
  assert.ok(
    renameOutOfHardIac.escalationReasons.some((r) => r.includes("matched hard-IaC billing path")),
  );
  const renameOutOfHeld = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: renameOutOfHardIac.escalationReasons,
    semanticClassifierOutcome: cleanAllowOutcome,
    changedPaths: ["scripts/runner.yml"],
  });
  assert.equal(renameOutOfHeld.mergeRiskHold, true);

  const configuredThresholdHonored = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: { ...cleanAllowOutcome, confidence: 0.75 },
    semanticClearConfidenceThreshold: 0.9,
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(configuredThresholdHonored.mergeRiskHold, true);
  assert.equal(configuredThresholdHonored.pipelineOutcome, "hold");

  const holdFloorNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: [
      "matched HOLD_PATH_FLOOR (automation.json)",
      "matched escalateOn rule 'billing'",
    ],
    semanticClassifierOutcome: { ...cleanAllowOutcome, mode: "enforcing", confidence: 1 },
  });
  assert.equal(holdFloorNeverCleared.mergeRiskHold, true);
  assert.equal(holdFloorNeverCleared.verifyHold, true);
  assert.equal(holdFloorNeverCleared.pipelineOutcome, "hold");

  const securityPathNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'security-path'"],
    semanticClassifierOutcome: cleanAllowOutcome,
  });
  assert.equal(securityPathNeverCleared.mergeRiskHold, true);
  assert.equal(securityPathNeverCleared.pipelineOutcome, "hold");

  const costRiskAxisNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      axis: "cost-risk",
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(costRiskAxisNeverCleared.mergeRiskHold, true);

  const humanReviewRequiredNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      humanReviewRequired: true,
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(humanReviewRequiredNeverCleared.mergeRiskHold, true);

  const lowConfidenceNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      confidence: 0.55,
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(lowConfidenceNeverCleared.mergeRiskHold, true);

  const classifierOffNeverCleared = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched escalateOn rule 'billing'"],
    semanticClassifierOutcome: {
      ...cleanAllowOutcome,
      mode: "off",
    },
    changedPaths: ["src/quota-label.ts"],
  });
  assert.equal(classifierOffNeverCleared.mergeRiskHold, true);

  const emptyReasonsFailClosed = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: [],
    semanticClassifierOutcome: cleanAllowOutcome,
  });
  assert.equal(emptyReasonsFailClosed.mergeRiskHold, true);

  const ownerReleasedHoldFloor = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
    ownerRelease: {
      valid: true,
      source: "owner-release-command",
      actorLogin: "owner",
      matchedSha: HEAD_SHA,
      reason: `merge-risk hold released by owner (owner) for ${HEAD_SHA.slice(0, 7)} via owner-release-command`,
    },
  });
  assert.equal(ownerReleasedHoldFloor.mergeRiskHold, false);
  assert.equal(ownerReleasedHoldFloor.ownerReleased, true);
  assert.equal(ownerReleasedHoldFloor.verifyHold, false);
  assert.equal(ownerReleasedHoldFloor.pipelineOutcome, "pass");
  assert.equal(ownerReleasedHoldFloor.shouldSetFailed, false);
  assert.ok(ownerReleasedHoldFloor.advisoryReasons.some((r) => r.includes("released by owner")));

  const wrongShaReleaseStillHolds = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
    ownerRelease: {
      valid: false,
      reason: "no valid SHA-bound owner release receipt found",
    },
  });
  assert.equal(wrongShaReleaseStillHolds.mergeRiskHold, true);
  assert.equal(wrongShaReleaseStillHolds.ownerReleased, false);
  assert.equal(wrongShaReleaseStillHolds.pipelineOutcome, "hold");

  const mismatchedMatchedShaStillHolds = reducePrPipelineVerdicts({
    ...basePass,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/_pr-run-checks.yml)"],
    ownerRelease: {
      valid: true,
      source: "owner-release-command",
      actorLogin: "owner",
      matchedSha: "b".repeat(40),
      reason: "stale receipt for prior commit",
    },
  });
  assert.equal(mismatchedMatchedShaStillHolds.mergeRiskHold, true);
  assert.equal(mismatchedMatchedShaStillHolds.pipelineOutcome, "hold");
});

test("an owner release answers the review questions that the held commit showed, and nothing else", () => {
  const finding = {
    severity: "error",
    path: "src/quota-label.ts",
    line: 1,
    message: "Agents start runs without a prompt.",
    action: "Ask the owner.",
  };
  const review = (verdict: string) => ({
    p1: {
      data: {
        ...basePass.codeVerdictsByPartition.p1.data,
        verdict,
        findings: verdict === "pass" ? [] : [finding],
      },
    },
  });
  const reduce = (
    verdicts: { code?: string; security?: string },
    release?: { matchedSha?: string; answeredReviews?: readonly string[] },
  ) =>
    reducePrPipelineVerdicts({
      ...basePass,
      mergeRiskEscalated: false,
      codeVerdictsByPartition: review(verdicts.code ?? "pass"),
      securityVerdictsByPartition: review(verdicts.security ?? "pass"),
      ownerRelease: release && {
        valid: true,
        source: "owner-release-command",
        matchedSha: HEAD_SHA,
        reason: "released by owner",
        ...release,
      },
    }).pipelineOutcome;
  const answersBoth = { answeredReviews: ["code", "security"] };

  assert.equal(reduce({ security: "escalate" }), "hold");
  assert.equal(reduce({ security: "escalate" }, answersBoth), "pass");
  assert.equal(reduce({ code: "escalate" }), "hold");
  assert.equal(reduce({ code: "escalate" }, answersBoth), "pass");

  assert.equal(reduce({ security: "escalate" }, {}), "hold");
  assert.equal(reduce({ security: "escalate" }, { answeredReviews: ["code"] }), "hold");
  assert.equal(
    reduce({ security: "escalate" }, { ...answersBoth, matchedSha: "b".repeat(40) }),
    "hold",
  );
  assert.equal(reduce({ security: "fail" }, answersBoth), "fail");
  assert.equal(reduce({ code: "changes-requested" }, answersBoth), "fail");
});
