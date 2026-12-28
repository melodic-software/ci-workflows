import assert from "node:assert/strict";
import test from "node:test";

import {
  buildRiskDigestPayload,
  type EvaluateMergeRiskPolicyInput,
  evaluateMergeRiskPolicy,
  formatRiskDigestMarkdown,
  type MergeRiskPolicyDecisionSummary,
  type MergeRiskPolicyRuntimeContext,
  reducePrPipelineVerdicts,
} from "../src/index.ts";

const HEAD_SHA = "c0ffee1234567890abcdef1234567890abcdef12";

const TRUSTED_OWNER = Object.freeze({
  isSameRepo: true,
  authorLogin: "org-owner",
  authorId: 101,
  trustedOwnerIds: [101],
});

function buildLivePolicyCallback(
  policyInput: Omit<
    EvaluateMergeRiskPolicyInput,
    "headSha" | "securityVerdict" | "securityFindingsCount" | "codeVerdict" | "codeFindingsCount"
  >,
  prNumber: number,
) {
  return (runtimeCtx: MergeRiskPolicyRuntimeContext): MergeRiskPolicyDecisionSummary => {
    const decision = evaluateMergeRiskPolicy({
      ...policyInput,
      headSha: HEAD_SHA,
      securityVerdict: runtimeCtx.securityVerdict,
      securityFindingsCount: runtimeCtx.securityFindingsCount,
      securityReviewInfraFailed: runtimeCtx.securityReviewInfraFailed,
      codeVerdict: runtimeCtx.codeVerdict,
      codeFindingsCount: runtimeCtx.codeFindingsCount,
      config: { requireVerifiedSecurityPass: true, ...policyInput.config },
    });
    const digestMarkdown = decision.digestRequired
      ? formatRiskDigestMarkdown(
          buildRiskDigestPayload({
            repository: "melodic-software/ci-workflows",
            prNumber,
            headSha: HEAD_SHA,
            decision,
          }),
        )
      : undefined;
    return Object.freeze({
      tier: decision.tier,
      holdRequired: decision.holdRequired,
      digestRequired: decision.digestRequired,
      ownerReleaseApplied: decision.ownerReleaseApplied,
      reasons: decision.reasons,
      advisoryNotes: decision.advisoryNotes,
      ...(digestMarkdown === undefined ? {} : { digestMarkdown }),
    });
  };
}

function runPipelineWithPolicy(params: {
  readonly prNumber: number;
  readonly policyInput: Omit<
    EvaluateMergeRiskPolicyInput,
    "headSha" | "securityVerdict" | "securityFindingsCount"
  >;
  readonly legacyEscalated?: boolean;
  readonly legacyReasons?: readonly string[];
  readonly securityVerdict?: "pass" | "fail";
}) {
  const secVerdict = params.securityVerdict ?? "pass";
  const files = params.policyInput.files.map((f) => f.filename);
  return reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "p1", partitionId: "p1", requiredFilesReviewed: files }],
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {
      p1: {
        leg: "primary",
        data: {
          head_sha: HEAD_SHA,
          partition_id: "p1",
          coverage_mode: "full",
          files_reviewed: files,
          verdict: "pass",
          findings: [],
        },
      },
    },
    securityVerdictsByPartition: {
      p1: {
        leg: "primary",
        data: {
          head_sha: HEAD_SHA,
          partition_id: "p1",
          coverage_mode: "full",
          files_reviewed: files,
          verdict: secVerdict,
          findings:
            secVerdict === "fail"
              ? [
                  {
                    severity: "critical",
                    path: files[0] ?? "src/a.ts",
                    line: 1,
                    message: "sec fail",
                  },
                ]
              : [],
        },
      },
    },
    mergeRiskEscalated: params.legacyEscalated ?? true,
    mergeRiskEscalationReasons: params.legacyReasons ?? [
      "matched HOLD_PATH_FLOOR (automation.json)",
    ],
    evaluatePolicy: buildLivePolicyCallback(params.policyInput, params.prNumber),
  });
}

test("live reducePrPipelineVerdicts enforces 3-tier policy: reversible/FP PRs pass with digest instead of needs-human", () => {
  const ccar860 = runPipelineWithPolicy({
    prNumber: 860,
    policyInput: {
      actor: TRUSTED_OWNER,
      files: [{ filename: "automation.json" }],
      hunks: [
        {
          filename: "automation.json",
          removedLines: ['"affectedTestCommand": "dotnet test"'],
          addedLines: ['"affectedTestCommand": "dotnet run --project tests"'],
        },
      ],
    },
  });
  assert.equal(ccar860.pipelineOutcome, "pass");
  assert.equal(ccar860.mergeRiskHold, false);
  assert.equal(ccar860.verifyHold, false);
  assert.equal(ccar860.shouldSetFailed, false);
  assert.equal(ccar860.policyTier, "allow-with-digest");
  assert.ok(ccar860.advisoryReasons.some((r) => r.includes("risk-digest (allow-with-digest)")));
  assert.ok(ccar860.riskDigestMarkdown?.includes("allow-with-digest"));

  const ccp24115 = runPipelineWithPolicy({
    prNumber: 24115,
    legacyReasons: ["matched escalateOn rule 'billing'"],
    policyInput: {
      actor: TRUSTED_OWNER,
      files: [{ filename: "plugins/autonomy/reference/runner/escalation.md" }],
      hunks: [
        {
          filename: "plugins/autonomy/reference/runner/escalation.md",
          removedLines: ["old"],
          addedLines: ["new"],
        },
      ],
    },
  });
  assert.equal(ccp24115.pipelineOutcome, "pass");
  assert.equal(ccp24115.mergeRiskHold, false);
  assert.equal(ccp24115.policyTier, "allow");
  assert.equal(ccp24115.riskDigestMarkdown, undefined);
});

test("live reducePrPipelineVerdicts holds true critical risks and resolves them only via SHA-bound owner release when security passes", () => {
  const tailscaleHeld = runPipelineWithPolicy({
    prNumber: 1482,
    legacyEscalated: false,
    legacyReasons: [],
    policyInput: {
      actor: TRUSTED_OWNER,
      files: [{ filename: "tailscale/policy.hujson" }],
      hunks: [
        {
          filename: "tailscale/policy.hujson",
          removedLines: ['"dst": ["tag:ci:22"]'],
          addedLines: ['"dst": ["tag:ci:443"]'],
        },
      ],
    },
  });
  assert.equal(tailscaleHeld.pipelineOutcome, "hold");
  assert.equal(tailscaleHeld.mergeRiskHold, true);
  assert.equal(tailscaleHeld.verifyHold, true);
  assert.equal(tailscaleHeld.policyTier, "hold-critical");

  const tailscaleReleased = runPipelineWithPolicy({
    prNumber: 1482,
    legacyEscalated: false,
    legacyReasons: [],
    policyInput: {
      actor: TRUSTED_OWNER,
      files: [{ filename: "tailscale/policy.hujson" }],
      hunks: [
        {
          filename: "tailscale/policy.hujson",
          removedLines: ['"dst": ["tag:ci:22"]'],
          addedLines: ['"dst": ["tag:ci:443"]'],
        },
      ],
      ownerRelease: {
        expectedHeadSha: HEAD_SHA,
        trustedOwnerIds: [101],
        holdCreatedAt: "2026-12-25T18:00:00Z",
        comments: [
          {
            authorId: 101,
            authorLogin: "org-owner",
            body: `/release-hold ${HEAD_SHA}`,
            createdAt: "2026-12-25T18:30:00Z",
            updatedAt: "2026-12-25T18:30:00Z",
          },
        ],
      },
    },
  });
  assert.equal(tailscaleReleased.pipelineOutcome, "pass");
  assert.equal(tailscaleReleased.mergeRiskHold, false);
  assert.equal(tailscaleReleased.policyTier, "allow-with-digest");
  assert.ok(tailscaleReleased.advisoryReasons.some((r) => r.includes("org-owner")));

  const secFailNeverOverridden = runPipelineWithPolicy({
    prNumber: 1482,
    securityVerdict: "fail",
    policyInput: {
      actor: TRUSTED_OWNER,
      files: [{ filename: "tailscale/policy.hujson" }],
      hunks: [
        {
          filename: "tailscale/policy.hujson",
          removedLines: [],
          addedLines: ['"action": "accept"'],
        },
      ],
      ownerRelease: {
        expectedHeadSha: HEAD_SHA,
        trustedOwnerIds: [101],
        holdCreatedAt: "2026-12-25T18:00:00Z",
        comments: [
          {
            authorId: 101,
            authorLogin: "org-owner",
            body: `/release-hold ${HEAD_SHA}`,
            createdAt: "2026-12-25T18:30:00Z",
            updatedAt: "2026-12-25T18:30:00Z",
          },
        ],
      },
    },
  });
  assert.equal(secFailNeverOverridden.pipelineOutcome, "fail");
  assert.equal(secFailNeverOverridden.mergeRiskHold, true);
  assert.equal(secFailNeverOverridden.policyTier, "hold-critical");
});

test("live reducePrPipelineVerdicts allows clean verified Dependabot workflow bumps while holding critical IaC and pinned-to-unpinned downgrades", () => {
  const dependabotActor = {
    isSameRepo: true,
    authorLogin: "dependabot[bot]",
    authorId: 49699333,
    authorIsBot: true,
    dependabotCommitsVerified: true,
  };
  const runDependabot = (
    file: string,
    removed: readonly string[],
    added: readonly string[],
    codeFindings: readonly { severity: string; path: string; line: number; message: string }[] = [],
  ) =>
    reducePrPipelineVerdicts({
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      dependabotTier: "review",
      dependabotCommitsVerified: true,
      partitions: [{ id: "p1", partitionId: "p1", requiredFilesReviewed: [file] }],
      expectedCoverageMode: "full",
      codeVerdictsByPartition: {
        p1: {
          leg: "primary",
          data: {
            head_sha: HEAD_SHA,
            partition_id: "p1",
            coverage_mode: "full",
            files_reviewed: [file],
            verdict: "pass",
            findings: codeFindings,
          },
        },
      },
      securityVerdictsByPartition: {
        p1: {
          leg: "primary",
          data: {
            head_sha: HEAD_SHA,
            partition_id: "p1",
            coverage_mode: "full",
            files_reviewed: [file],
            verdict: "pass",
            findings: [],
          },
        },
      },
      evaluatePolicy: buildLivePolicyCallback(
        {
          actor: dependabotActor,
          files: [{ filename: file }],
          hunks: [{ filename: file, removedLines: removed, addedLines: added }],
        },
        777,
      ),
    });

  const tagBump = runDependabot(
    ".github/workflows/ci.yml",
    ["      - uses: actions/checkout@v4"],
    ["      - uses: actions/checkout@v5"],
  );
  assert.equal(tagBump.pipelineOutcome, "pass");
  assert.equal(tagBump.mergeRiskHold, false);
  assert.equal(tagBump.policyTier, "allow");

  const pinnedDowngrade = runDependabot(
    ".github/workflows/ci.yml",
    [
      "      - uses: actions/checkout@v4",
      "      - uses: actions/checkout@1111111111111111111111111111111111111111",
    ],
    ["      - uses: actions/checkout@v5", "      - uses: actions/checkout@v5"],
  );
  assert.equal(pinnedDowngrade.pipelineOutcome, "hold");
  assert.equal(pinnedDowngrade.mergeRiskHold, true);
  assert.equal(pinnedDowngrade.policyTier, "hold-critical");

  const terraformHeld = runDependabot(
    "infra/providers.tf",
    ['  version = "~> 3.100"'],
    ['  version = "~> 3.101"'],
  );
  assert.equal(terraformHeld.pipelineOutcome, "hold");
  assert.equal(terraformHeld.mergeRiskHold, true);
  assert.equal(terraformHeld.policyTier, "hold-critical");

  const codeWarningHeld = runDependabot(
    ".github/workflows/ci.yml",
    ["      - uses: actions/checkout@v4"],
    ["      - uses: actions/checkout@v5"],
    [{ severity: "warning", path: ".github/workflows/ci.yml", line: 1, message: "check pin" }],
  );
  assert.equal(codeWarningHeld.pipelineOutcome, "hold");
  assert.equal(codeWarningHeld.mergeRiskHold, true);
  assert.equal(codeWarningHeld.policyTier, "hold-critical");
});

test("live reducePrPipelineVerdicts fails without sticky needs-human when security artifact is missing on reversible-local PR", () => {
  const missingArtifactResult = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "p1", partitionId: "p1", requiredFilesReviewed: ["src/app.ts"] }],
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {
      p1: {
        leg: "primary",
        data: {
          head_sha: HEAD_SHA,
          partition_id: "p1",
          coverage_mode: "full",
          files_reviewed: ["src/app.ts"],
          verdict: "pass",
          findings: [],
        },
      },
    },
    securityVerdictsByPartition: { p1: null },
    evaluatePolicy: buildLivePolicyCallback(
      {
        actor: TRUSTED_OWNER,
        files: [{ filename: "src/app.ts" }],
        hunks: [{ filename: "src/app.ts", removedLines: [], addedLines: ["export const x = 1;"] }],
      },
      778,
    ),
  });
  assert.equal(missingArtifactResult.pipelineOutcome, "fail");
  assert.equal(missingArtifactResult.mergeRiskHold, false);
});

test("live reducePrPipelineVerdicts preserves break-glass semantic-classifier advisory alongside policyDecision", () => {
  const result = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "p1", partitionId: "p1", requiredFilesReviewed: ["src/app.ts"] }],
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {
      p1: {
        leg: "primary",
        data: {
          head_sha: HEAD_SHA,
          partition_id: "p1",
          coverage_mode: "full",
          files_reviewed: ["src/app.ts"],
          verdict: "pass",
          findings: [],
        },
      },
    },
    securityVerdictsByPartition: {
      p1: {
        leg: "primary",
        data: {
          head_sha: HEAD_SHA,
          partition_id: "p1",
          coverage_mode: "full",
          files_reviewed: ["src/app.ts"],
          verdict: "pass",
          findings: [],
        },
      },
    },
    semanticClassifierOutcome: {
      mode: "enforcing",
      status: "pass",
      axis: "intent-change",
      humanReviewRequired: false,
      scopeDeltaChanged: false,
      policySelfEdit: false,
      breakGlassApplied: true,
      confidence: 0.9,
      reason: "break-glass label relaxed intent-change hold",
    },
    evaluatePolicy: buildLivePolicyCallback(
      {
        actor: TRUSTED_OWNER,
        files: [{ filename: "src/app.ts" }],
        hunks: [{ filename: "src/app.ts", removedLines: [], addedLines: ["export const x = 1;"] }],
      },
      779,
    ),
  });
  assert.equal(result.pipelineOutcome, "pass");
  assert.equal(result.mergeRiskHold, false);
  assert.ok(
    result.advisoryReasons.some((reason) => reason.includes("[break-glass semantic-classifier]")),
    `expected break-glass advisory, got: ${JSON.stringify(result.advisoryReasons)}`,
  );
});
