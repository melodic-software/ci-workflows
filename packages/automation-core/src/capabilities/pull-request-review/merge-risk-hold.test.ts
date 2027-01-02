import assert from "node:assert/strict";
import test from "node:test";

import { HOLD_PATH_FLOOR, scoreMergeRisk } from "./index.ts";

test("HOLD_PATH_FLOOR always escalates deterministic merge risk on every trust-root path", () => {
  assert.deepEqual(
    HOLD_PATH_FLOOR.map((entry) => entry.id),
    [
      "**/CODEOWNERS",
      "**/.gitmodules",
      "check-settings",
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
    "repository-linter.json",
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

test("HOLD_PATH_FLOOR catches renames out of protected paths while ignoring unchanged copy sources", () => {
  const renamedPaths = [
    ".github/CODEOWNERS",
    ".gitmodules",
    "automation.json",
    "repository-linter.json",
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
