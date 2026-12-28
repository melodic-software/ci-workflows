import assert from "node:assert/strict";
import test from "node:test";

import { HEAD_SHA, TRUSTED_OWNER } from "./diff-provenance.fixture.ts";
import {
  evaluateMergeRiskPolicy,
  parseUnifiedDiffHunks,
  parseUnifiedDiffHunksStrict,
} from "./index.ts";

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
    addedLineNumbers: [1],
    removedLineNumbers: [1],
  });
  assert.deepEqual(hunks[1], {
    filename: ".github/CODEOWNERS",
    addedLines: [],
    removedLines: ["* @org-owner"],
    addedLineNumbers: [],
    removedLineNumbers: [1],
  });
  assert.deepEqual(hunks[2], {
    filename: "docs/my file.md",
    addedLines: ["new"],
    removedLines: ["old"],
    addedLineNumbers: [1],
    removedLineNumbers: [1],
  });
  assert.deepEqual(hunks[3], {
    filename: "docs/café.md",
    addedLines: ["after"],
    removedLines: ["before"],
    addedLineNumbers: [1],
    removedLineNumbers: [1],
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

test("rename/copy into workflow holds non-control transfers and hunkless copies while allowing benign control copies", () => {
  for (const status of ["R100", "C100"] as const) {
    const renamedIn = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/x.yml", oldFilename: "docs/x.yml", status }],
      hunks: [],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(renamedIn.tier, "hold-critical", `expected hold for ${status} from docs`);
    assert.equal(renamedIn.holdRequired, true, `expected holdRequired for ${status}`);
  }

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
  assert.equal(
    partialCopyWithBenignHunksAllowed.tier,
    "allow-with-digest",
    "C075 copy from an existing workflow with benign hunks should allow-with-digest",
  );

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
  assert.equal(
    partialCopyFromNonControlHeld.tier,
    "hold-critical",
    "C075 copy from non-control path must hold because unshown copied lines are unreviewed",
  );
});

test("automation.json allowlist holds non-allowlisted control or multi-key edits", () => {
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
    assert.equal(
      autoJsonHeld.tier,
      "hold-critical",
      `expected hold for automation.json: ${badLine}`,
    );
  }
});
