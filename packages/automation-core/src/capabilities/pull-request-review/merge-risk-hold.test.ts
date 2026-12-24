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
  assert.equal(reduced.pipelineOutcome, "hold");
  assert.equal(reduced.shouldSetFailed, true);
  assert.ok(
    reduced.holdReasons.some((reason) => reason.includes("HOLD_PATH_FLOOR")),
    `expected holdReasons to cite HOLD_PATH_FLOOR, got: ${reduced.holdReasons.join("; ")}`,
  );
});
