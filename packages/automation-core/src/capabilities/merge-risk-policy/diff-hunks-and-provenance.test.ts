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

test("critical verdict/staging enforcement files always require hold-critical", () => {
  for (const criticalFile of [
    "packages/automation-core/src/capabilities/pull-request-review/verdict-reducer.ts",
    ".github/actions/run-automation-core/commands/pr-verdict-policy.ts",
    ".github/actions/run-automation-core/commands/pr-verdicts.ts",
    ".github/scripts/stage-policy-input.mjs",
    ".github/scripts/stage-pr-payloads.mjs",
    ".github/scripts/stage-pr-diff-files.mjs",
    ".github/scripts/stage-pr-policy.mjs",
    ".github/scripts/stage-pr-verdicts.mjs",
    ".github/scripts/stage-default-branch.mjs",
    ".github/scripts/git-auth-env.mjs",
    ".github/scripts/pr-git.mjs",
    ".github/scripts/workflow-yaml.cjs",
    ".github/scripts/load-standards-module.cjs",
    ".github/scripts/standards-engines/github-actions-conventions/workflow-yaml.mjs",
    "vendor/yaml.min.cjs",
    ".github/scripts/automation-pr-review-holds.mjs",
    ".github/scripts/automation-pr-review-label-state.mjs",
    ".github/scripts/automation-pr-review-ops.mjs",
    ".github/scripts/dependabot-policy/dependabot-policy-core.mjs",
    ".github/scripts/github-api-client/github-request-core.mjs",
    ".github/scripts/trusted-actors/trusted-actors-core.mjs",
  ]) {
    const decision = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: criticalFile }],
      hunks: [{ filename: criticalFile, removedLines: [], addedLines: ["const x = 1;"] }],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(decision.tier, "hold-critical", `expected hold-critical for ${criticalFile}`);
  }
});

test("workflow permissions, composite actions, and security gate ref bumps vs removals", () => {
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
  assert.equal(
    replacedPermissionsHardening.tier,
    "allow-with-digest",
    "replacing permissions with empty block should allow-with-digest",
  );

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
  assert.equal(
    compositeContinueOnError.tier,
    "hold-critical",
    "continue-on-error: true in composite action must hold",
  );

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
  assert.equal(
    gateShaBumpAllowed.tier,
    "allow-with-digest",
    "SHA bump on security gate action should allow-with-digest",
  );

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
  assert.equal(commentedOutGateHeld.tier, "hold-critical", "commented-out gate must hold");
});

test("single-line workflow if conditions allow tightening but hold removals, weakening, and comment spoofing", () => {
  const ghExpr = (body: string) => ["$", "{{ ", body, " }}"].join("");
  const cases: readonly {
    readonly id: string;
    readonly removedLines: readonly string[];
    readonly addedLines: readonly string[];
    readonly expectedTier: "allow-with-digest" | "hold-critical";
  }[] = [
    {
      id: "strict conjunction tightening",
      removedLines: ["      - if: github.event_name == 'pull_request'"],
      addedLines: ["      - if: github.event_name == 'pull_request' && github.actor == 'trusted'"],
      expectedTier: "allow-with-digest",
    },
    {
      id: "removed list-item if gate",
      removedLines: ["      - if: github.actor == 'trusted'"],
      addedLines: [],
      expectedTier: "hold-critical",
    },
    {
      id: "replaced restrictive if with always()",
      removedLines: [`      if: ${ghExpr("github.actor == 'trusted'")}`],
      addedLines: [`      if: ${ghExpr("always()")}`],
      expectedTier: "hold-critical",
    },
    {
      id: "replaced gate with unrelated condition",
      removedLines: ["      if: github.actor == 'trusted'"],
      addedLines: ["      if: inputs.verbose == 'true'"],
      expectedTier: "hold-critical",
    },
    {
      id: "weakened with always() conjunction",
      removedLines: ["      if: github.actor == 'trusted'"],
      addedLines: ["      if: always() && github.actor == 'trusted'"],
      expectedTier: "hold-critical",
    },
    {
      id: "spoofed conjunction hidden in trailing YAML comment",
      removedLines: ["      if: github.actor == 'trusted'"],
      addedLines: ["      if: inputs.verbose # && github.actor == 'trusted'"],
      expectedTier: "hold-critical",
    },
    {
      id: "replaced expression with truthy string literal",
      removedLines: [`      if: ${ghExpr("needs.resolve.outputs.should-run == 'true'")}`],
      addedLines: [`      if: ${ghExpr("'needs.resolve.outputs.should-run == true'")}`],
      expectedTier: "hold-critical",
    },
    {
      id: "enclosing YAML double quotes around identical expression allowed",
      removedLines: ["      if: github.actor == 'trusted'"],
      addedLines: ["      if: \"github.actor == 'trusted'\""],
      expectedTier: "allow-with-digest",
    },
    {
      id: "newly added if: false disabling a step",
      removedLines: [],
      addedLines: ["      if: false"],
      expectedTier: "hold-critical",
    },
    {
      id: "weakened with && false disabling a gate",
      removedLines: ["      if: github.actor == 'trusted'"],
      addedLines: ["      if: github.actor == 'trusted' && false"],
      expectedTier: "hold-critical",
    },
    {
      id: "workflow adds secrets: inherit",
      removedLines: [],
      addedLines: ["    secrets: inherit"],
      expectedTier: "hold-critical",
    },
    {
      id: "workflow adds unpinned docker:// action",
      removedLines: [],
      addedLines: ["      - uses: docker://alpine:latest"],
      expectedTier: "hold-critical",
    },
    {
      id: "workflow adds digest-pinned docker:// action allowed",
      removedLines: [],
      addedLines: [
        "      - uses: docker://alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ],
      expectedTier: "allow-with-digest",
    },
  ];

  for (const testCase of cases) {
    const decision = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: [
        {
          filename: ".github/workflows/ci.yml",
          removedLines: testCase.removedLines,
          addedLines: testCase.addedLines,
        },
      ],
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(decision.tier, testCase.expectedTier, testCase.id);
  }
});

test("multiline if: >- workflow conditions hold removed clauses or disjunctions and allow strict additions", () => {
  const openExpr = ["$", "{{"].join("");
  const removedClausePatch = [
    "diff --git a/.github/workflows/pr-review-resolve-trigger.yml b/.github/workflows/pr-review-resolve-trigger.yml",
    "--- a/.github/workflows/pr-review-resolve-trigger.yml",
    "+++ b/.github/workflows/pr-review-resolve-trigger.yml",
    "@@ -98,6 +98,6 @@",
    "     name: Resolve Dependabot Review",
    "     if: >-",
    `       ${openExpr} vars.DEPENDABOT_REVIEW_ENABLED == 'true'`,
    "       && github.event.workflow_run.actor.login == 'dependabot[bot]'",
    "-      && github.event.workflow_run.head_repository.full_name == github.repository }}",
    "+      }}",
    "     runs-on: ubuntu-slim",
  ].join("\n");
  const removedParsed = parseUnifiedDiffHunksStrict(removedClausePatch);
  assert.equal(removedParsed.ok, true, "removed-clause patch must parse");
  if (removedParsed.ok) {
    const decision = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/pr-review-resolve-trigger.yml" }],
      hunks: removedParsed.hunks,
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(
      decision.tier,
      "hold-critical",
      "removing repository guard clause from multiline if: >- must hold",
    );
  }

  const tightenedClausePatch = [
    "diff --git a/.github/workflows/pr-review-resolve-trigger.yml b/.github/workflows/pr-review-resolve-trigger.yml",
    "--- a/.github/workflows/pr-review-resolve-trigger.yml",
    "+++ b/.github/workflows/pr-review-resolve-trigger.yml",
    "@@ -98,6 +98,7 @@",
    "     name: Resolve Dependabot Review",
    "     if: >-",
    `       ${openExpr} vars.DEPENDABOT_REVIEW_ENABLED == 'true'`,
    "       && github.event.workflow_run.actor.login == 'dependabot[bot]'",
    "-      && github.event.workflow_run.head_repository.full_name == github.repository }}",
    "+      && github.event.workflow_run.head_repository.full_name == github.repository",
    "+      && github.event.workflow_run.conclusion == 'success' }}",
    "     runs-on: ubuntu-slim",
  ].join("\n");
  const tightenedParsed = parseUnifiedDiffHunksStrict(tightenedClausePatch);
  assert.equal(tightenedParsed.ok, true, "tightened-clause patch must parse");
  if (tightenedParsed.ok) {
    const decision = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/pr-review-resolve-trigger.yml" }],
      hunks: tightenedParsed.hunks,
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(
      decision.tier,
      "allow-with-digest",
      "adding a strict && clause to multiline if: >- should allow-with-digest",
    );
  }

  const loosenedDisjunctionPatch = [
    "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -10,3 +10,4 @@",
    "     if: >-",
    "       github.actor == 'trusted'",
    "+      || always()",
    "     steps:",
  ].join("\n");
  const loosenedParsed = parseUnifiedDiffHunksStrict(loosenedDisjunctionPatch);
  assert.equal(loosenedParsed.ok, true, "disjunction patch must parse");
  if (loosenedParsed.ok) {
    const decision = evaluateMergeRiskPolicy({
      headSha: HEAD_SHA,
      actor: TRUSTED_OWNER,
      files: [{ filename: ".github/workflows/ci.yml" }],
      hunks: loosenedParsed.hunks,
      securityVerdict: "pass",
      securityFindingsCount: 0,
    });
    assert.equal(
      decision.tier,
      "hold-critical",
      "adding || always() inside multiline if: >- must hold",
    );
  }

  const contextlessContinuationRemoval = evaluateMergeRiskPolicy({
    headSha: HEAD_SHA,
    actor: TRUSTED_OWNER,
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: ["      && needs.review-pull-request.outputs.pipeline-outcome == 'pass'"],
        addedLines: [],
      },
    ],
    securityVerdict: "pass",
    securityFindingsCount: 0,
  });
  assert.equal(
    contextlessContinuationRemoval.tier,
    "hold-critical",
    "removing && expression continuation line without if: context must hold",
  );
});
