import assert from "node:assert/strict";
import test from "node:test";

import { HEAD_SHA, TRUSTED_OWNER } from "./diff-provenance.fixture.ts";
import { evaluateMergeRiskPolicy, parseUnifiedDiffHunksStrict } from "./index.ts";

test("critical verdict/staging enforcement files always require hold-critical", () => {
  for (const criticalFile of [
    "packages/automation-core/src/capabilities/pull-request-review/verdict-reducer.ts",
    "packages/automation-core/src/capabilities/pull-request-review/owner-release-match.ts",
    ".github/actions/run-automation-core/commands/pr-verdict-owner-release.ts",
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
