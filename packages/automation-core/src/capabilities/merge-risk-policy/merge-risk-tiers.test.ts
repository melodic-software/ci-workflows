import assert from "node:assert/strict";
import test from "node:test";

import {
  buildRiskDigestPayload,
  evaluateMergeRiskPolicy,
  formatRiskDigestMarkdown,
  parseOwnerReleaseCommand,
} from "./index.ts";
import { HEAD_SHA, OLD_SHA } from "./merge-risk-policy.fixture.ts";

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
