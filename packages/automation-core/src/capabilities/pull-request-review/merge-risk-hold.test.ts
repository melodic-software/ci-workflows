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

test("clean verified Dependabot review-tier PRs are exempt from merge-risk hold while findings still block", () => {
  const cleanDependabot = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    dependabotTier: "manual-review",
    partitions: [{ id: "1", partitionId: "p1" }],
    expectedCoverageMode: "full",
    codeVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full",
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
          coverage_mode: "full",
          files_reviewed: [".github/workflows/ci.yml"],
          findings: [],
        },
      },
    },
    specResult: "skipped",
    mergeRiskEscalated: true,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/ci.yml)"],
  });
  assert.equal(cleanDependabot.verifyHold, false);
  assert.equal(cleanDependabot.mergeRiskHold, false);
  assert.equal(cleanDependabot.pipelineOutcome, "pass");

  const withFinding = reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    dependabotTier: "manual-review",
    partitions: [{ id: "1", partitionId: "p1" }],
    expectedCoverageMode: "full",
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
    securityVerdictsByPartition: {
      p1: {
        data: {
          verdict: "pass",
          head_sha: HEAD_SHA,
          coverage_mode: "full",
          files_reviewed: [".github/workflows/ci.yml"],
          findings: [],
        },
      },
    },
    specResult: "skipped",
    mergeRiskEscalated: true,
    mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (.github/workflows/ci.yml)"],
  });
  assert.equal(withFinding.verifyHold, true);
  assert.equal(withFinding.mergeRiskHold, true);
  assert.equal(withFinding.pipelineOutcome, "hold");
});
