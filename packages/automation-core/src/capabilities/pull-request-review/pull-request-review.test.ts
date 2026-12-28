import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { promptOverridePath, SECTIONED_PROMPT_STAGES } from "#shared/configuration/index.ts";

import {
  assertSoundSpecVerifyArtifact,
  detectOpenPrOverlap,
  SoundnessViolationError,
  scoreMergeRisk,
  shouldSkipSecurityReview,
  shouldSkipSpecVerify,
} from "./index.ts";
import { HEAD_SHA } from "./pull-request-review.fixture.ts";

test("spec-verify.md documents Acceptance criteria, Done when, and complete bug-report criteria sources", () => {
  const prompt = readFileSync(path.join(import.meta.dirname, "spec-verify.md"), "utf8");
  for (const heading of [
    "Acceptance criteria",
    "Done when",
    "Steps to reproduce",
    "Expected behavior",
    "Actual behavior",
  ]) {
    assert.ok(prompt.includes(heading), `spec-verify.md must document ${heading}`);
  }
});

test("D3 shouldSkipSpecVerify short-circuits missing linked-issue criteria before NEVER_SKIP_SPEC_PATTERNS", () => {
  const workflowFiles = [
    { filename: ".github/workflows/ci.yml" },
    { filename: "AGENTS.md" },
    {
      filename: "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
    },
  ];

  const skipMissingBool = shouldSkipSpecVerify({
    files: workflowFiles,
    hasLinkedIssueCriteria: false,
  });
  assert.equal(skipMissingBool.skip, true);
  assert.equal(skipMissingBool.verdict, "skip");

  const skipZeroCount = shouldSkipSpecVerify({
    files: workflowFiles,
    linkedIssueCriteriaCount: 0,
  });
  assert.equal(skipZeroCount.skip, true);

  const requireWhenPresent = shouldSkipSpecVerify({
    files: workflowFiles,
    hasLinkedIssueCriteria: true,
    linkedIssueCriteriaCount: 2,
  });
  assert.equal(requireWhenPresent.skip, false);
  assert.equal(requireWhenPresent.unskippedPaths.length, 3);
  assert.equal(
    shouldSkipSpecVerify({
      files: [{ filename: "docs/guide.md" }],
      filesTruncated: true,
    }).skip,
    false,
  );
  const noFiles = shouldSkipSpecVerify({
    files: [],
    hasLinkedIssueCriteria: true,
    skipPaths: ["docs/*.md"],
  });
  assert.equal(noFiles.skip, false);
  assert.match(noFiles.reason, /no files/iu);

  const noSkipPaths = shouldSkipSpecVerify({
    files: [{ filename: "docs/a.md" }],
    hasLinkedIssueCriteria: true,
    skipPaths: [],
  });
  assert.equal(noSkipPaths.skip, false);
  assert.match(noSkipPaths.reason, /no skipPaths/iu);
  assert.equal(
    shouldSkipSpecVerify({
      files: [{ filename: "docs/a.md" }],
      hasLinkedIssueCriteria: true,
      skipPaths: ["docs/*.md"],
    }).skip,
    true,
  );
  assert.equal(
    shouldSkipSpecVerify({
      files: [{ filename: "docs/nested/a.md" }],
      hasLinkedIssueCriteria: true,
      skipPaths: ["docs/*.md"],
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSpecVerify({
      files: [
        { filename: "nested/dir/notes.md" },
        { filename: "docs/v1.md" },
        { filename: "changelogs/a/b.txt" },
      ],
      hasLinkedIssueCriteria: true,
      skipPaths: ["**/notes.md", "docs/??.md", "changelogs/**"],
    }).skip,
    true,
  );
});

test("scoreMergeRisk and shouldSkipSecurityReview remain strictly fail-closed", () => {
  const risk = scoreMergeRisk({
    files: [
      {
        filename: ".github/workflows/deploy.yml",
        additions: 20,
        deletions: 5,
        changes: 25,
      },
    ],
  });
  assert.equal(risk.escalateToLlm, true);
  assert.equal(risk.tier, "medium");

  const highRisk = scoreMergeRisk({
    files: [
      { filename: "src/auth.ts", additions: 5, deletions: 0, changes: 5 },
      { filename: "src/lock.ts", additions: 5, deletions: 0, changes: 5 },
    ],
    escalateOn: [],
  });
  assert.equal(highRisk.score, 55);
  assert.equal(highRisk.tier, "high");
  assert.equal(highRisk.escalateToLlm, false);

  const criticalRisk = scoreMergeRisk({
    files: [
      { filename: "src/auth.ts", additions: 5, deletions: 0, changes: 5 },
      { filename: "db/schema.sql", additions: 5, deletions: 0, changes: 5 },
      { filename: "src/lock.ts", additions: 5, deletions: 0, changes: 5 },
    ],
    escalateOn: [],
  });
  assert.equal(criticalRisk.score, 80);
  assert.equal(criticalRisk.tier, "critical");
  assert.equal(criticalRisk.escalateToLlm, true);

  const zeroOrDerivedChanges = scoreMergeRisk({
    files: [JSON.parse('{"filename":"src/app.ts","additions":300,"deletions":250}')],
  });
  assert.equal(zeroOrDerivedChanges.totalChangedLines, 550);
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "AGENTS.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "low",
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "docs/guide.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "low",
    }).skip,
    true,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [
        {
          filename: ".changes/guardrails/fix-note.md",
          oldMode: "000000",
          newMode: "100644",
        },
      ],
      mergeRiskTier: "low",
    }).skip,
    true,
  );
  for (const unsafeFile of [
    { filename: "docs/guide.md" },
    { filename: "docs/guide.md", oldMode: "", newMode: "100644" },
    { filename: "docs/guide.md", oldMode: "100644", newMode: "" },
    { filename: "docs/guide.md", oldMode: "000000", newMode: "000000" },
    { filename: "   ", oldMode: "100644", newMode: "100644" },
    { filename: "docs\\guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "docs/\0guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "/docs/guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "./docs/guide.md", oldMode: "100644", newMode: "100644" },
    { filename: "docs/sub/../guide.md", oldMode: "100644", newMode: "100644" },
    {
      filename: "docs/conventions/pr.md",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "docs/contracts/lane.md",
      oldMode: "100644",
      newMode: "100644",
    },
    { filename: "docs/review/rules.md", oldMode: "100644", newMode: "100644" },
    ...SECTIONED_PROMPT_STAGES.map((stage) => ({
      filename: promptOverridePath(stage),
      oldMode: "100644",
      newMode: "100644",
    })),
    { filename: "docs/SECURITY.md", oldMode: "100644", newMode: "100644" },
    { filename: "docs/REVIEW.md", oldMode: "100644", newMode: "100644" },
    { filename: "src/app.ts", oldMode: "100644", newMode: "100644" },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      isBinary: true,
    },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      isSubmodule: true,
    },
    { filename: "docs/guide.md", oldMode: "120000", newMode: "100644" },
    { filename: "docs/guide.md", oldMode: "100644", newMode: "100755" },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      previousFilename: "src/app.ts",
    },
    {
      filename: "docs/guide.md",
      oldMode: "100644",
      newMode: "100644",
      oldFilename: "docs/old.md",
      previousFilename: "src/secret.ts",
    },
  ]) {
    assert.equal(
      shouldSkipSecurityReview({
        files: [unsafeFile],
        mergeRiskTier: "low",
      }).skip,
      false,
      JSON.stringify(unsafeFile),
    );
  }
  assert.equal(
    shouldSkipSecurityReview({
      files: [JSON.parse("null")],
      mergeRiskTier: "low",
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "docs/guide.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "low",
      filesTruncated: true,
    }).skip,
    false,
  );
  assert.equal(
    shouldSkipSecurityReview({
      files: [{ filename: "docs/guide.md", oldMode: "100644", newMode: "100644" }],
      mergeRiskTier: "medium",
    }).skip,
    false,
  );
});

test("D6 detectOpenPrOverlap warns advisories on normal overlap and escalates only on restricted paths", () => {
  const advisory = detectOpenPrOverlap({
    currentPrNumber: 10,
    changedFiles: ["src/a.ts", "src/b.ts"],
    openPrs: [
      { prNumber: 10, changedFiles: [".github/workflows/ci.yml"] },
      { prNumber: 12, changedFiles: ["src/b.ts", "src/c.ts"] },
    ],
  });
  assert.equal(advisory.hasOverlap, true);
  assert.equal(advisory.shouldEscalate, false);
  assert.equal(advisory.severity, "advisory");

  const escalated = detectOpenPrOverlap({
    currentPrNumber: 10,
    changedFiles: [
      "schemas/v1/otel-span.schema.json",
      "packages/automation-core/src/shared/kernel/types.ts",
    ],
    openPrs: [{ prNumber: 15, changedFiles: ["schemas/v1/otel-span.schema.json"] }],
  });
  assert.equal(escalated.hasOverlap, true);
  assert.equal(escalated.shouldEscalate, true);
  assert.equal(escalated.severity, "escalate");
  assert.deepEqual(escalated.restrictedOverlappingFiles, ["schemas/v1/otel-span.schema.json"]);
});

test("spec-verify soundness rejects empty criteria, missing evidence or a non-zero exit code on pass", () => {
  assert.throws(
    () =>
      assertSoundSpecVerifyArtifact(
        { head_sha: HEAD_SHA, verdict: "pass", criteria_checked: [] },
        HEAD_SHA,
      ),
    SoundnessViolationError,
  );
  assert.throws(
    () =>
      assertSoundSpecVerifyArtifact(
        {
          head_sha: HEAD_SHA,
          verdict: "pass",
          criteria_checked: [
            {
              status: "pass",
              exit_code: 0,
              proof_command: "node --test",
              evidence: "   ",
            },
          ],
        },
        HEAD_SHA,
      ),
    SoundnessViolationError,
  );
  assert.throws(
    () =>
      assertSoundSpecVerifyArtifact(
        {
          head_sha: HEAD_SHA,
          verdict: "pass",
          criteria_checked: [
            {
              status: "pass",
              exit_code: 1,
              proof_command: "node --test",
              evidence: "5 passed",
            },
          ],
        },
        HEAD_SHA,
      ),
    /carried non-zero exit_code 1/u,
  );
  const valid = assertSoundSpecVerifyArtifact(
    {
      head_sha: HEAD_SHA,
      verdict: "pass",
      criteria_checked: [
        {
          status: "pass",
          exit_code: 0,
          proof_command: "node --test",
          evidence: "5 passed",
        },
      ],
    },
    HEAD_SHA,
  );
  assert.equal(valid.verdict, "pass");
});
