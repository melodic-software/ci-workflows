import assert from "node:assert/strict";
import test from "node:test";

import {
  buildRiskDigestPayload,
  evaluateActorTrust,
  evaluateBlastRadius,
  evaluateChangeDirection,
  evaluateMergeRiskPolicy,
  formatOwnerReleaseReceiptComment,
  formatRiskDigestMarkdown,
  parseOwnerReleaseCommand,
  verifyOwnerReleaseReceipt,
} from "./index.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const OLD_SHA = "0000000000000000000000000000000000000001";

test("evaluateActorTrust separates fork, verified/unverified Dependabot, org bots, and trusted owners", () => {
  assert.equal(
    evaluateActorTrust({ isSameRepo: false, authorLogin: "owner", authorAssociation: "OWNER" })
      .level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "dependabot[bot]",
      dependabotCommitsVerified: true,
    }).level,
    "verified-dependabot",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "dependabot[bot]",
      dependabotCommitsVerified: false,
    }).level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "melodic-standards-sync[bot]",
      authorIsBot: true,
    }).level,
    "org-automation-bot",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "maintainer",
      authorId: 42,
      trustedOwnerIds: [42],
    }).level,
    "trusted-owner",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "melodic-ai",
      authorIsBot: false,
    }).level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "melodic-ai[bot]",
      authorIsBot: false,
    }).level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "random-contributor",
      authorAssociation: "CONTRIBUTOR",
    }).level,
    "untrusted-external",
  );
});

test("evaluateChangeDirection distinguishes weakening/widening from hardening, cron cuts, and neutral edits", () => {
  const zizmorWeakening = evaluateChangeDirection({
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: pedantic"],
        addedLines: ["persona: regular"],
      },
    ],
  });
  assert.equal(zizmorWeakening.direction, "control-weakening");

  const zizmorAuditorLoosened = evaluateChangeDirection({
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: auditor"],
        addedLines: ["persona: pedantic"],
      },
    ],
  });
  assert.equal(zizmorAuditorLoosened.direction, "control-weakening");

  const zizmorTightenedToAuditor = evaluateChangeDirection({
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: pedantic"],
        addedLines: ["persona: auditor"],
      },
    ],
  });
  assert.equal(zizmorTightenedToAuditor.direction, "control-hardening");

  const inlineTriggerAndChecksWrite = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["on: [push, workflow_run]", "  checks: write"],
      },
    ],
  });
  assert.equal(inlineTriggerAndChecksWrite.direction, "permission-widening");

  const workflowWidening = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["  id-token: write"],
      },
    ],
  });
  assert.equal(workflowWidening.direction, "permission-widening");

  const unpinnedAction = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["      - uses: some-org/some-action@v2"],
      },
    ],
  });
  assert.equal(unpinnedAction.direction, "permission-widening");

  const cronReduction = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/maintenance-run-review-evals.yml" }],
    hunks: [
      {
        filename: ".github/workflows/maintenance-run-review-evals.yml",
        removedLines: ["    - cron: '0 6 * * 1'"],
        addedLines: ["    - cron: '0 6 1 * *'"],
        documents: {
          base: { on: { schedule: [{ cron: "0 6 * * 1" }] } },
          head: { on: { schedule: [{ cron: "0 6 1 * *" }] } },
        },
      },
    ],
  });
  assert.equal(cronReduction.direction, "control-hardening");

  const secretRedactionHardening = evaluateChangeDirection({
    files: [{ filename: "packages/automation-core/src/shared/runtime/token-redaction.ts" }],
    hunks: [
      {
        filename: "packages/automation-core/src/shared/runtime/token-redaction.ts",
        removedLines: [],
        addedLines: ["const REDACT_AZURE_PATTERN = /~8Q~/gu;"],
      },
    ],
  });
  assert.equal(secretRedactionHardening.direction, "control-hardening");

  const mixedCron = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/maintenance-run-review-evals.yml" }],
    hunks: [
      {
        filename: ".github/workflows/maintenance-run-review-evals.yml",
        removedLines: ["    - cron: '0 6 * * 1'", "    - cron: '0 7 * * 2'"],
        addedLines: ["    - cron: '0 6 1 * *'", "    - cron: '* * * * *'"],
      },
    ],
  });
  assert.equal(mixedCron.direction, "cost-increasing");

  const terraformResource = evaluateChangeDirection({
    files: [{ filename: "infra/main.tf" }],
    hunks: [
      {
        filename: "infra/main.tf",
        removedLines: [],
        addedLines: ['resource "azurerm_kubernetes_cluster" "main" {'],
      },
    ],
  });
  assert.equal(terraformResource.direction, "cost-increasing");

  const bicepResource = evaluateChangeDirection({
    files: [{ filename: "infra/main.bicep" }],
    hunks: [
      {
        filename: "infra/main.bicep",
        removedLines: [],
        addedLines: [
          "resource cluster 'Microsoft.ContainerService/managedClusters@2024-01-01' = {",
        ],
      },
    ],
  });
  assert.equal(bicepResource.direction, "cost-increasing");

  const pulumiResource = evaluateChangeDirection({
    files: [{ filename: "infra/BrokerStack.cs" }],
    hunks: [
      {
        filename: "infra/BrokerStack.cs",
        removedLines: [],
        addedLines: ['var cluster = new Azure.Cluster("prod");'],
      },
    ],
  });
  assert.equal(pulumiResource.direction, "cost-increasing");

  const missingHunks = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
  });
  assert.equal(missingHunks.direction, "unknown");

  const neutralTestCmd = evaluateChangeDirection({
    files: [{ filename: "automation.json" }],
    hunks: [
      {
        filename: "automation.json",
        removedLines: ['  "affectedTestCommand": "dotnet test"'],
        addedLines: ['  "affectedTestCommand": "dotnet run --project tests"'],
      },
    ],
  });
  assert.equal(neutralTestCmd.direction, "neutral-or-docs");
});

test("evaluateBlastRadius classifies local, CI digest, trust-root, and live-prod paths including renames", () => {
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "src/helper.ts" }] }).radius,
    "reversible-local",
  );
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "automation.json" }] }).radius,
    "reversible-ci",
  );
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "docs/review/policy.md" }] }).radius,
    "trust-root-control-plane",
  );
  assert.equal(
    evaluateBlastRadius({
      files: [{ filename: "docs/old.txt", oldFilename: ".github/CODEOWNERS", status: "R100" }],
    }).radius,
    "irreversible-live-prod",
  );
  assert.equal(
    evaluateBlastRadius({
      files: [{ filename: "docs/copy.txt", oldFilename: ".github/CODEOWNERS", status: "C100" }],
    }).radius,
    "reversible-local",
  );
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "tailscale/policy.hujson" }] }).radius,
    "irreversible-live-prod",
  );
});

test("verifyOwnerReleaseReceipt enforces SHA binding, owner identity, and hold timestamp", () => {
  const marker = formatOwnerReleaseReceiptComment(HEAD_SHA);
  assert.equal(parseOwnerReleaseCommand(marker)?.shaToken, HEAD_SHA);
  assert.equal(parseOwnerReleaseCommand("/release-hold a1b2c3d")?.shaToken, "a1b2c3d");

  const approvedReview = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    reviews: [
      {
        authorId: 101,
        authorLogin: "owner",
        state: "APPROVED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(approvedReview.valid, true);
  assert.equal(approvedReview.source, "owner-review-approval");

  const commandRelease = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(commandRelease.valid, true);
  assert.equal(commandRelease.source, "owner-release-command");
  assert.equal(commandRelease.matchedSha, HEAD_SHA);

  const shortPrefixRejectedByDefault = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA.slice(0, 8)}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(shortPrefixRejectedByDefault.valid, false);

  const missingHoldTimestampRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(missingHoldTimestampRejected.valid, false);

  assert.equal(parseOwnerReleaseCommand(`log output\n${marker}`), null);
  assert.equal(parseOwnerReleaseCommand("```\n/release-hold a1b2c3d\n```"), null);

  const appCommentRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
        performedViaGithubApp: true,
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(appCommentRejected.valid, false);

  const editedCommentRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:35:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(editedCommentRejected.valid, false);

  const missingUpdatedAtRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${HEAD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(missingUpdatedAtRejected.valid, false);

  const staleShaRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    holdCreatedAt: "2026-12-25T18:00:00Z",
    comments: [
      {
        authorLogin: "owner",
        body: `/release-hold ${OLD_SHA}`,
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(staleShaRejected.valid, false);

  const untrustedActorRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    holdCreatedAt: "2026-12-25T18:00:00Z",
    comments: [
      {
        authorLogin: "outsider",
        body: formatOwnerReleaseReceiptComment(HEAD_SHA),
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
  });
  assert.equal(untrustedActorRejected.valid, false);

  const preHoldRejected = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: formatOwnerReleaseReceiptComment(HEAD_SHA),
        createdAt: "2026-12-25T17:00:00Z",
        updatedAt: "2026-12-25T17:00:00Z",
      },
    ],
    holdCreatedAt: "2026-12-25T18:00:00Z",
  });
  assert.equal(preHoldRejected.valid, false);

  const supersededChangesRequested = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    reviews: [
      {
        authorId: 101,
        authorLogin: "owner",
        state: "APPROVED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:10:00Z",
      },
      {
        authorId: 101,
        authorLogin: "owner",
        state: "CHANGES_REQUESTED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:20:00Z",
      },
    ],
  });
  assert.equal(supersededChangesRequested.valid, false);

  const supersededDismissed = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerIds: [101],
    reviews: [
      {
        authorId: 101,
        authorLogin: "owner",
        state: "APPROVED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:10:00Z",
      },
      {
        authorId: 101,
        authorLogin: "owner",
        state: "DISMISSED",
        commitId: HEAD_SHA,
        submittedAt: "2026-12-25T18:20:00Z",
      },
    ],
  });
  assert.equal(supersededDismissed.valid, false);

  const malformedHoldTimestamp = verifyOwnerReleaseReceipt({
    expectedHeadSha: HEAD_SHA,
    trustedOwnerLogins: ["owner"],
    comments: [
      {
        authorLogin: "owner",
        body: formatOwnerReleaseReceiptComment(HEAD_SHA),
        createdAt: "2026-12-25T18:30:00Z",
        updatedAt: "2026-12-25T18:30:00Z",
      },
    ],
    holdCreatedAt: "not-a-valid-date",
  });
  assert.equal(malformedHoldTimestamp.valid, false);
});

test("evaluateMergeRiskPolicy produces 3-tier outcomes and resolves #23758 deadlock via SHA-bound owner release", () => {
  const ownerActor = {
    isSameRepo: true,
    authorLogin: "owner",
    authorId: 101,
    trustedOwnerIds: [101],
  };

  const localRoutine = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: "plugins/autonomy/skills/ops/reference/runner-escalation.md" }],
  });
  assert.equal(localRoutine.tier, "allow");
  assert.equal(localRoutine.holdRequired, false);
  assert.equal(localRoutine.digestRequired, false);

  const ciNeutral = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: "automation.json" }],
    hunks: [
      {
        filename: "automation.json",
        removedLines: ['"affectedTestCommand": "dotnet test"'],
        addedLines: ['"affectedTestCommand": "dotnet run --project tests"'],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(ciNeutral.tier, "allow-with-digest");
  assert.equal(ciNeutral.holdRequired, false);
  assert.equal(ciNeutral.digestRequired, true);

  const liveProdHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: "tailscale/policy.hujson" }],
    hunks: [
      {
        filename: "tailscale/policy.hujson",
        removedLines: ['"action": "accept"'],
        addedLines: ['"action": "accept", "src": ["group:admins"]'],
      },
    ],
  });
  assert.equal(liveProdHeld.tier, "hold-critical");
  assert.equal(liveProdHeld.holdRequired, true);

  const releasedDeadlock = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["  contents: write"],
      },
    ],
    ownerRelease: {
      expectedHeadSha: HEAD_SHA,
      trustedOwnerIds: [101],
      holdCreatedAt: "2026-12-25T18:00:00Z",
      comments: [
        {
          authorId: 101,
          authorLogin: "owner",
          body: `/release-hold ${HEAD_SHA}`,
          createdAt: "2026-12-25T18:30:00Z",
          updatedAt: "2026-12-25T18:30:00Z",
        },
      ],
    },
  });
  assert.equal(releasedDeadlock.tier, "allow-with-digest");
  assert.equal(releasedDeadlock.holdRequired, false);
  assert.equal(releasedDeadlock.ownerReleaseApplied, true);

  const zizmorLooseningHeldEvenOnLocalRadius = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: pedantic"],
        addedLines: ["persona: regular"],
      },
    ],
  });
  assert.equal(zizmorLooseningHeldEvenOnLocalRadius.tier, "hold-critical");
  assert.equal(zizmorLooseningHeldEvenOnLocalRadius.holdRequired, true);

  const semanticSecurityCriticalOnLocalHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: "src/auth/session.ts" }],
    hunks: [{ filename: "src/auth/session.ts", addedLines: ["return true;"], removedLines: [] }],
    semanticClassifierOutcome: {
      mode: "enforcing",
      status: "hold",
      humanReviewRequired: true,
      axis: "security-critical",
      confidence: 0.9,
      scopeDeltaChanged: false,
      policySelfEdit: false,
      breakGlassApplied: false,
      reason: "Auth bypass",
    },
  });
  assert.equal(semanticSecurityCriticalOnLocalHeld.tier, "hold-critical");
  assert.equal(semanticSecurityCriticalOnLocalHeld.holdRequired, true);

  const advisorySemanticStaysAdvisory = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: "src/auth/session.ts" }],
    hunks: [{ filename: "src/auth/session.ts", addedLines: ["return true;"], removedLines: [] }],
    semanticClassifierOutcome: {
      mode: "advisory",
      status: "advisory-hold",
      humanReviewRequired: true,
      axis: "security-critical",
      confidence: 0.9,
      scopeDeltaChanged: false,
      policySelfEdit: false,
      breakGlassApplied: false,
      reason: "Advisory warning only",
    },
  });
  assert.equal(advisorySemanticStaysAdvisory.tier, "allow");
  assert.equal(advisorySemanticStaysAdvisory.holdRequired, false);

  for (const axis of ["none", "intent-change", "design-change"] as const) {
    const enforcingOtherAxisHeld = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: ownerActor,
      files: [{ filename: "src/auth/session.ts" }],
      hunks: [{ filename: "src/auth/session.ts", addedLines: ["const x = 1;"], removedLines: [] }],
      semanticClassifierOutcome: {
        mode: "enforcing",
        status: "hold",
        humanReviewRequired: true,
        axis,
        confidence: 0,
        scopeDeltaChanged: false,
        policySelfEdit: false,
        breakGlassApplied: false,
        reason: `Enforcing classifier hold (${axis})`,
      },
    });
    assert.equal(enforcingOtherAxisHeld.tier, "hold-critical");
    assert.equal(enforcingOtherAxisHeld.holdRequired, true);
    assert.ok(
      enforcingOtherAxisHeld.reasons.some((r) =>
        r.includes(`enforcing semantic-classifier held (${axis})`),
      ),
    );
  }

  const pureCodeownersRenameHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [
      { filename: "docs/former-owners.md", oldFilename: ".github/CODEOWNERS", status: "R100" },
    ],
    hunks: [],
  });
  assert.equal(pureCodeownersRenameHeld.changeDirection.direction, "control-weakening");
  assert.equal(pureCodeownersRenameHeld.tier, "hold-critical");
  assert.equal(pureCodeownersRenameHeld.holdRequired, true);

  const staleHeadBindingRejected = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: "infra/main.tf" }],
    hunks: [{ filename: "infra/main.tf", addedLines: ['resource "a" "b" {}'], removedLines: [] }],
    ownerRelease: {
      expectedHeadSha: OLD_SHA,
      trustedOwnerIds: [101],
      holdCreatedAt: "2026-12-25T18:00:00Z",
      comments: [
        {
          authorId: 101,
          authorLogin: "owner",
          body: `/release-hold ${OLD_SHA}`,
          createdAt: "2026-12-25T18:30:00Z",
          updatedAt: "2026-12-25T18:30:00Z",
        },
      ],
    },
  });
  assert.equal(staleHeadBindingRejected.tier, "hold-critical");
  assert.equal(staleHeadBindingRejected.ownerReleaseApplied, false);

  const secFailNotOverridable = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      { filename: ".github/workflows/ci.yml", addedLines: ["  contents: write"], removedLines: [] },
    ],
    securityVerdict: "fail",
    ownerRelease: {
      expectedHeadSha: HEAD_SHA,
      trustedOwnerIds: [101],
      holdCreatedAt: "2026-12-25T18:00:00Z",
      comments: [
        {
          authorId: 101,
          authorLogin: "owner",
          body: `/release-hold ${HEAD_SHA}`,
          createdAt: "2026-12-25T18:30:00Z",
          updatedAt: "2026-12-25T18:30:00Z",
        },
      ],
    },
  });
  assert.equal(secFailNotOverridable.ownerRelease?.valid, true);
  assert.equal(secFailNotOverridable.tier, "hold-critical");
  assert.equal(secFailNotOverridable.ownerReleaseApplied, false);

  const missingHunksCiHold = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: ownerActor,
    files: [{ filename: ".github/workflows/ci.yml" }],
  });
  assert.equal(missingHunksCiHold.changeDirection.direction, "unknown");
  assert.equal(missingHunksCiHold.tier, "hold-critical");

  const externalRenameSourceHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: { isSameRepo: false, authorLogin: "fork-user" },
    files: [{ filename: "docs/example.md", oldFilename: "src/index.ts", status: "R100" }],
    hunks: [],
  });
  assert.equal(externalRenameSourceHeld.tier, "hold-critical");
  assert.equal(externalRenameSourceHeld.holdRequired, true);

  const digest = buildRiskDigestPayload({
    repository: "melodic-software/ci-workflows",
    prNumber: 23758,
    headSha: HEAD_SHA,
    decision: releasedDeadlock,
    generatedAt: "2026-12-25T18:31:00Z",
  });
  const md = formatRiskDigestMarkdown(digest);
  assert.match(md, /allow-with-digest/u);
  assert.match(md, /Owner Release/u);

  const externalForkHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: { isSameRepo: false, authorLogin: "fork-user" },
    files: [{ filename: "src/index.ts" }],
  });
  assert.equal(externalForkHeld.tier, "hold-critical");
  assert.equal(externalForkHeld.holdRequired, true);

  const dependabotActor = {
    isSameRepo: true,
    authorLogin: "dependabot[bot]",
    dependabotCommitsVerified: true,
  };
  const dependabotSecFail = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: dependabotActor,
    files: [{ filename: "package.json" }],
    securityVerdict: "fail",
  });
  assert.equal(dependabotSecFail.tier, "hold-critical");

  const dependabotTruncated = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: dependabotActor,
    files: [{ filename: "package.json" }],
    filesTruncated: true,
  });
  assert.equal(dependabotTruncated.tier, "hold-critical");

  const dependabotTrustRoot = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: dependabotActor,
    files: [{ filename: "src/lanes-token-broker/package.json" }],
  });
  assert.equal(dependabotTrustRoot.tier, "hold-critical");
});

test("the release command counts on the first line, with an explanation only below it", () => {
  const command = `/release-hold ${HEAD_SHA}`;
  const accepted = [
    command,
    `${command}\n\nAll checks passed.`,
    `${command} \r\nAll checks passed.`,
    `\r\n  \n${command}`,
  ];
  for (const body of accepted) {
    assert.equal(parseOwnerReleaseCommand(body)?.shaToken, HEAD_SHA, body);
  }
  const refused = [
    `Do not post this:\n${command}`,
    `> ${command}`,
    `${command} is wrong`,
    `    ${command}`,
    `\n    ${command}\n\nThis is how a release looks.`,
  ];
  for (const body of refused) {
    assert.equal(parseOwnerReleaseCommand(body), null, body);
  }
});
