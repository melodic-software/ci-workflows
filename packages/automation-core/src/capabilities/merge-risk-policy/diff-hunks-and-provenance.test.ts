import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateMergeRiskPolicy,
  parseUnifiedDiffHunks,
  parseUnifiedDiffHunksStrict,
} from "./index.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

const TRUSTED_OWNER = Object.freeze({
  isSameRepo: true,
  authorLogin: "org-owner",
  authorId: 101,
  trustedOwnerIds: [101],
});

test("parseUnifiedDiffHunks parses additions, deletions, deleted files, and git-quoted paths", () => {
  const patch = [
    "diff --git a/.github/zizmor.yml b/.github/zizmor.yml",
    "--- a/.github/zizmor.yml",
    "+++ b/.github/zizmor.yml",
    "@@ -1 +1 @@",
    "-persona: pedantic",
    "+persona: regular",
    "diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS",
    "deleted file mode 100644",
    "--- a/.github/CODEOWNERS",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-* @org-owner",
    'diff --git "a/docs/my file.md" "b/docs/my file.md"',
    '--- "a/docs/my file.md"',
    '+++ "b/docs/my file.md"',
    "@@ -1 +1 @@",
    "-old",
    "+new",
    'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
    '--- "a/docs/caf\\303\\251.md"',
    '+++ "b/docs/caf\\303\\251.md"',
    "@@ -1 +1 @@",
    "-before",
    "+after",
  ].join("\n");

  const hunks = parseUnifiedDiffHunks(patch);
  assert.equal(hunks.length, 4);
  assert.deepEqual(hunks[0], {
    filename: ".github/zizmor.yml",
    addedLines: ["persona: regular"],
    removedLines: ["persona: pedantic"],
  });
  assert.deepEqual(hunks[1], {
    filename: ".github/CODEOWNERS",
    addedLines: [],
    removedLines: ["* @org-owner"],
  });
  assert.deepEqual(hunks[2], {
    filename: "docs/my file.md",
    addedLines: ["new"],
    removedLines: ["old"],
  });
  assert.deepEqual(hunks[3], {
    filename: "docs/café.md",
    addedLines: ["after"],
    removedLines: ["before"],
  });
});

test("parseUnifiedDiffHunksStrict ignores spoofed +++/--- lines inside hunk bodies and rejects truncated hunks", () => {
  const spoofedPatch = [
    "diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS",
    "--- a/.github/CODEOWNERS",
    "+++ b/.github/CODEOWNERS",
    "@@ -1,2 +1,2 @@",
    "+++ b/README.md",
    "--- sql comment",
    "-* @org-owner",
    "+* @other",
  ].join("\n");

  const parsed = parseUnifiedDiffHunksStrict(spoofedPatch);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0]?.filename, ".github/CODEOWNERS");
  assert.deepEqual(parsed.hunks[0]?.addedLines, ["++ b/README.md", "* @other"]);
  assert.deepEqual(parsed.hunks[0]?.removedLines, ["-- sql comment", "* @org-owner"]);

  const truncatedPatch = [
    "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -1,3 +1,3 @@",
    "-only-one",
    "+only-one",
  ].join("\n");
  assert.equal(parseUnifiedDiffHunksStrict(truncatedPatch).ok, false);
});

test("securityVerdict skip on CI path holds when requireVerifiedSecurityPass is enabled, and commit provenance downgrades untrusted pushers", () => {
  const skippedSecurityHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      { filename: ".github/workflows/ci.yml", removedLines: ["run: a"], addedLines: ["run: b"] },
    ],
    securityVerdict: "skip",
    securityFindingsCount: 0,
    config: { requireVerifiedSecurityPass: true },
  });
  assert.equal(skippedSecurityHeld.tier, "hold-critical");
  assert.equal(skippedSecurityHeld.holdRequired, true);

  const untrustedPusherHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: {
      ...TRUSTED_OWNER,
      commits: [
        {
          authorId: 999,
          authorLogin: "outsider",
          committerId: 999,
          committerLogin: "outsider",
          verified: true,
        },
      ],
    },
    files: [{ filename: "src/app.ts" }],
    hunks: [{ filename: "src/app.ts", removedLines: [], addedLines: ["export const x = 1;"] }],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(untrustedPusherHeld.actorTrust.level, "untrusted-external");
  assert.equal(untrustedPusherHeld.tier, "hold-critical");

  const unsignedCommitHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: {
      ...TRUSTED_OWNER,
      commits: [
        {
          authorId: 101,
          authorLogin: "org-owner",
          committerId: 101,
          committerLogin: "org-owner",
          verified: false,
        },
      ],
    },
    files: [{ filename: "src/app.ts" }],
    hunks: [{ filename: "src/app.ts", removedLines: [], addedLines: ["export const x = 1;"] }],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(unsignedCommitHeld.actorTrust.level, "untrusted-external");
  assert.equal(unsignedCommitHeld.tier, "hold-critical");

  const sameActionTagBumpNotWidening = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      - uses: actions/checkout@v4"],
        addedLines: ["      - uses: actions/checkout@v5"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(sameActionTagBumpNotWidening.tier, "allow-with-digest");
  assert.equal(sameActionTagBumpNotWidening.holdRequired, false);

  const dependabotReviewUnverifiedSecHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: {
      isSameRepo: true,
      authorLogin: "dependabot[bot]",
      authorId: 49699333,
      authorIsBot: true,
      dependabotCommitsVerified: true,
    },
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      - uses: actions/checkout@v4"],
        addedLines: ["      - uses: actions/checkout@v5"],
      },
    ],
    codeVerdict: "pass",
    codeFindingsCount: 0,
    securityVerdict: "skip",
    securityFindingsCount: 0,
    dependabotAutoSkip: false,
    config: { requireVerifiedSecurityPass: true },
  });
  assert.equal(dependabotReviewUnverifiedSecHeld.tier, "hold-critical");
  assert.equal(dependabotReviewUnverifiedSecHeld.holdRequired, true);

  const dependabotReviewCodeWarningHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: {
      isSameRepo: true,
      authorLogin: "dependabot[bot]",
      authorId: 49699333,
      authorIsBot: true,
      dependabotCommitsVerified: true,
    },
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      - uses: actions/checkout@v4"],
        addedLines: ["      - uses: actions/checkout@v5"],
      },
    ],
    codeVerdict: "pass",
    codeFindingsCount: 1,
    securityVerdict: "pass",
    securityFindingsCount: 0,
    dependabotAutoSkip: false,
    config: { requireVerifiedSecurityPass: true },
  });
  assert.equal(dependabotReviewCodeWarningHeld.tier, "hold-critical");
  assert.equal(dependabotReviewCodeWarningHeld.holdRequired, true);

  const nonBotLookalikeAccountHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: {
      ...TRUSTED_OWNER,
      commits: [
        {
          authorId: 888,
          authorLogin: "melodic-ai",
          authorType: "User",
          committerId: 888,
          committerLogin: "melodic-ai",
          committerType: "User",
          verified: true,
        },
      ],
    },
    files: [{ filename: "src/app.ts" }],
    hunks: [{ filename: "src/app.ts", removedLines: [], addedLines: ["export const x = 1;"] }],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(nonBotLookalikeAccountHeld.actorTrust.level, "untrusted-external");
  assert.equal(nonBotLookalikeAccountHeld.tier, "hold-critical");
});

test("Round 5 hardening: R100/C100 into workflows, automation.json allowlist, replaced vs removed workflow controls, composite actions, and critical verdict files", () => {
  for (const status of ["R100", "C100"] as const) {
    const renamedIn = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/x.yml", oldFilename: "docs/x.yml", status }],
      hunks: [],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(renamedIn.tier, "hold-critical", status);
    assert.equal(renamedIn.holdRequired, true, status);
  }

  for (const badLine of [
    '  "enabled": false,',
    '  "workflowPolicies": "advisory",',
    '  "osvScannerMode": "advisory",',
    '  "trustedBots": ["extra-bot"],',
    '  "draft": true, "enabled": false,',
  ]) {
    const autoJsonHeld = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: "automation.json" }],
      hunks: [{ filename: "automation.json", removedLines: [], addedLines: [badLine] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(autoJsonHeld.tier, "hold-critical", badLine);
  }

  const replacedPermissionsHardening = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["permissions: { contents: read }"],
        addedLines: ["permissions: {}"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(replacedPermissionsHardening.tier, "allow-with-digest");
  assert.equal(replacedPermissionsHardening.holdRequired, false);

  const tightenedIfCondition = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      - if: github.event_name == 'pull_request'"],
        addedLines: [
          "      - if: github.event_name == 'pull_request' && github.actor == 'trusted'",
        ],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(tightenedIfCondition.tier, "allow-with-digest");
  assert.equal(tightenedIfCondition.holdRequired, false);

  const removedListIfGate = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      - if: github.actor == 'trusted'"],
        addedLines: [],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(removedListIfGate.tier, "hold-critical");

  const compositeContinueOnError = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/actions/x/action.yml" }],
    hunks: [
      {
        filename: ".github/actions/x/action.yml",
        removedLines: [],
        addedLines: ["      continue-on-error: true"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(compositeContinueOnError.tier, "hold-critical");

  for (const criticalFile of [
    "packages/automation-core/src/capabilities/pull-request-review/verdict-reducer.ts",
    ".github/actions/run-automation-core/commands/pr-verdict-policy.ts",
    ".github/actions/run-automation-core/commands/pr-verdicts.ts",
    ".github/scripts/stage-policy-input.mjs",
    ".github/scripts/stage-pr-payloads.mjs",
    ".github/scripts/automation-pr-review-ops.mjs",
  ]) {
    const decision = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: criticalFile }],
      hunks: [{ filename: criticalFile, removedLines: [], addedLines: ["const x = 1;"] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(decision.tier, "hold-critical", criticalFile);
  }

  const ghExpr = (body: string) => ["$", "{{ ", body, " }}"].join("");
  const weakenedAlwaysIf = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [`      if: ${ghExpr("github.actor == 'trusted'")}`],
        addedLines: [`      if: ${ghExpr("always()")}`],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(weakenedAlwaysIf.tier, "hold-critical");

  const removedGatePlusUnrelatedIf = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      if: github.actor == 'trusted'"],
        addedLines: ["      if: inputs.verbose == 'true'"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(removedGatePlusUnrelatedIf.tier, "hold-critical");

  const gateShaBumpAllowed = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [
          "      - uses: melodic-software/ci-workflows/.github/actions/check-trusted-trigger@1111111111111111111111111111111111111111",
        ],
        addedLines: [
          "      - uses: melodic-software/ci-workflows/.github/actions/check-trusted-trigger@2222222222222222222222222222222222222222",
        ],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(gateShaBumpAllowed.tier, "allow-with-digest");

  const partialCopyWithBenignHunksAllowed = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [
      {
        filename: ".github/workflows/new.yml",
        oldFilename: ".github/workflows/ci.yml",
        status: "C075",
      },
    ],
    hunks: [
      {
        filename: ".github/workflows/new.yml",
        removedLines: [],
        addedLines: ["name: New CI", "permissions: {}"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(partialCopyWithBenignHunksAllowed.tier, "allow-with-digest");

  const partialCopyFromNonControlHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [
      { filename: ".github/workflows/new.yml", oldFilename: "docs/payload.txt", status: "C075" },
    ],
    hunks: [
      {
        filename: ".github/workflows/new.yml",
        removedLines: [],
        addedLines: ["name: New CI", "permissions: {}"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(partialCopyFromNonControlHeld.tier, "hold-critical");

  const commentedOutGateHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [
          "      - uses: melodic-software/ci-workflows/.github/actions/check-trusted-trigger@1111111111111111111111111111111111111111",
        ],
        addedLines: [
          "      # - uses: melodic-software/ci-workflows/.github/actions/check-trusted-trigger@1111111111111111111111111111111111111111",
        ],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(commentedOutGateHeld.tier, "hold-critical");

  const weakenedDisjunctionIfHeld = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      if: github.actor == 'trusted'"],
        addedLines: ["      if: always() && github.actor == 'trusted'"],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(weakenedDisjunctionIfHeld.tier, "hold-critical");
});
