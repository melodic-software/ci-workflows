import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import workflowYaml from "#scripts/workflow-yaml";

import { readStagedTruncationFlags, stagePolicyInputFile } from "./stage-policy-input.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RUN_CORE_CLI = path.join(REPO_ROOT, ".github/actions/run-automation-core/cli.ts");
const HEAD_SHA = "deadbeef1234567890abcdef1234567890abcdef";
const VERIFIED_OWNER_COMMITS = [
  {
    authorId: 101,
    authorLogin: "org-owner",
    authorType: "User",
    committerId: 101,
    committerLogin: "org-owner",
    committerType: "User",
    verified: true,
  },
];

function createStandardsDir(tmpDir, trustedHumanId) {
  const standardsDir = path.join(tmpDir, "standards");
  const targetDir = path.join(standardsDir, "components/trusted-actors");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, "trusted-actors.json"),
    JSON.stringify({
      version: 1,
      actors: [{ id: trustedHumanId, kind: "human", login: "org-owner" }],
    }),
    "utf8",
  );
  return standardsDir;
}

function runReducePrVerdicts(tmpDir, standardsDir, payload) {
  const payloadFile = path.join(tmpDir, "reduce-payload.json");
  const outFile = path.join(tmpDir, "github-output.txt");
  fs.writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
  fs.writeFileSync(outFile, "", "utf8");
  execFileSync(process.execPath, [RUN_CORE_CLI], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AUTOMATION_COMMAND: "reduce-pr-verdicts",
      AUTOMATION_PAYLOAD_FILE: payloadFile,
      AUTOMATION_WRITE_SUMMARY: "false",
      GITHUB_OUTPUT: outFile,
      STANDARDS_DIR: standardsDir,
    },
    encoding: "utf8",
  });
  const raw = fs.readFileSync(outFile, "utf8");
  const match = /result-json<<([^\n]+)\n([\s\S]*?)\n\1/u.exec(raw);
  if (match) return JSON.parse(match[2]);
  const lineMatch = /^result-json=(.+)$/mu.exec(raw);
  assert.ok(lineMatch, `missing result-json output in:\n${raw}`);
  return JSON.parse(lineMatch[1]);
}

function writeCleanPartitionReview(outputsDir, files) {
  fs.mkdirSync(outputsDir, { recursive: true });
  const verdict = {
    head_sha: HEAD_SHA,
    partition_id: "partition-01",
    coverage_mode: "full",
    files_reviewed: files,
    verdict: "pass",
    findings: [],
  };
  fs.writeFileSync(
    path.join(outputsDir, "automation-structured-output-code-review-p01-primary-1.json"),
    JSON.stringify(verdict),
    "utf8",
  );
  fs.writeFileSync(
    path.join(outputsDir, "automation-structured-output-security-review-p01-primary-1.json"),
    JSON.stringify(verdict),
    "utf8",
  );
}

test("stagePolicyInputFile + reduce-pr-verdicts allows trusted-owner automation.json test command edit and holds critical tailscale policy", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-e2e-"));
  try {
    const standardsDir = createStandardsDir(tmpDir, 101);
    const contextDir = path.join(tmpDir, "pr-context");
    const outputsDir = path.join(tmpDir, "outputs");
    const metaFile = path.join(tmpDir, "pr-meta.json");
    const riskFile = path.join(tmpDir, "merge-risk-input.json");
    const patchFile = path.join(tmpDir, "pr-full.patch");

    fs.writeFileSync(
      metaFile,
      JSON.stringify({
        pullNumber: 860,
        authorLogin: "org-owner",
        authorId: 101,
        authorIsBot: false,
        authorAssociation: "OWNER",
        isSameRepo: true,
        commitsTruncated: false,
        commits: VERIFIED_OWNER_COMMITS,
      }),
      "utf8",
    );
    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        files: [{ filename: "automation.json", status: "M", additions: 1, deletions: 1 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/automation.json b/automation.json",
        "--- a/automation.json",
        "+++ b/automation.json",
        "@@ -1 +1 @@",
        '-  "affectedTestCommand": "dotnet test"',
        '+  "affectedTestCommand": "dotnet run --project tests"',
      ].join("\n"),
      "utf8",
    );

    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });

    writeCleanPartitionReview(outputsDir, ["automation.json"]);
    const commentOutFile = path.join(tmpDir, "verdict-comment.md");
    const artifactOutFile = path.join(tmpDir, "verdict-artifact.md");
    const basePayload = {
      repository: "melodic-software/ci-workflows",
      prNumber: 860,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      mergeRiskEscalated: true,
      mergeRiskEscalationReasons: ["matched HOLD_PATH_FLOOR (automation.json)"],
      commentOutFile,
      artifactOutFile,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          { id: "01", partitionId: "partition-01", requiredFilesReviewed: ["automation.json"] },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    };

    const allowed = runReducePrVerdicts(tmpDir, standardsDir, basePayload);
    assert.equal(allowed.pipelineOutcome, "pass");
    assert.equal(allowed.mergeRiskHold, false);
    assert.equal(allowed.policyTier, "allow-with-digest");
    const renderedComment = fs.readFileSync(commentOutFile, "utf8");
    const renderedArtifact = fs.readFileSync(artifactOutFile, "utf8");
    assert.match(renderedComment, /allow-with-digest/u);
    assert.match(renderedComment, /automation\.json/u);
    assert.match(renderedArtifact, /### Risk Digest/u);
    assert.match(renderedArtifact, /allow-with-digest/u);

    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        files: [{ filename: "tailscale/policy.hujson", status: "M", additions: 1, deletions: 1 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/tailscale/policy.hujson b/tailscale/policy.hujson",
        "--- a/tailscale/policy.hujson",
        "+++ b/tailscale/policy.hujson",
        "@@ -1 +1 @@",
        '-  "dst": ["tag:ci:22"]',
        '+  "dst": ["tag:ci:443"]',
      ].join("\n"),
      "utf8",
    );
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    writeCleanPartitionReview(outputsDir, ["tailscale/policy.hujson"]);
    const tailscalePayload = {
      ...basePayload,
      prNumber: 1482,
      mergeRiskEscalated: false,
      mergeRiskEscalationReasons: [],
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: ["tailscale/policy.hujson"],
          },
        ],
      },
    };
    const held = runReducePrVerdicts(tmpDir, standardsDir, tailscalePayload);
    assert.equal(held.pipelineOutcome, "hold");
    assert.equal(held.mergeRiskHold, true);
    assert.equal(held.policyTier, "hold-critical");

    const released = runReducePrVerdicts(tmpDir, standardsDir, {
      ...tailscalePayload,
      ownerRelease: {
        holdCreatedAt: "2026-12-25T18:00:00Z",
        comments: [
          {
            authorId: 101,
            authorLogin: "org-owner",
            body: `/release-hold ${HEAD_SHA}`,
            createdAt: "2026-12-25T18:30:00Z",
            updatedAt: "2026-12-25T18:30:00Z",
          },
        ],
      },
    });
    assert.equal(released.pipelineOutcome, "pass");
    assert.equal(released.mergeRiskHold, false);
    assert.equal(released.policyTier, "allow-with-digest");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stagePolicyInputFile + reduce-pr-verdicts fails closed when a workflow hunk is missing or policy-input.json is malformed", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-failclosed-"));
  try {
    const standardsDir = createStandardsDir(tmpDir, 101);
    const contextDir = path.join(tmpDir, "pr-context");
    const outputsDir = path.join(tmpDir, "outputs");
    const metaFile = path.join(tmpDir, "pr-meta.json");
    const riskFile = path.join(tmpDir, "merge-risk-input.json");
    const patchFile = path.join(tmpDir, "pr-full.patch");

    fs.writeFileSync(
      metaFile,
      JSON.stringify({
        pullNumber: 900,
        authorLogin: "org-owner",
        authorId: 101,
        isSameRepo: true,
        commits: VERIFIED_OWNER_COMMITS,
      }),
      "utf8",
    );
    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        files: [
          { filename: ".github/workflows/ci.yml", status: "M", additions: 2, deletions: 0 },
          { filename: "README.md", status: "M", additions: 1, deletions: 0 },
        ],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -0,0 +1 @@",
        "+hello",
      ].join("\n"),
      "utf8",
    );

    const readmeOnlyRiskFile = path.join(tmpDir, "readme-only-risk.json");
    fs.writeFileSync(
      readmeOnlyRiskFile,
      JSON.stringify({
        files: [{ filename: "README.md", status: "M", additions: 1, deletions: 0 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: readmeOnlyRiskFile,
      PATCH_FILE: patchFile,
    });
    const stagedControl = JSON.parse(
      fs.readFileSync(path.join(contextDir, "policy-input.json"), "utf8"),
    );
    assert.equal(Array.isArray(stagedControl.hunks), true);
    assert.equal(stagedControl.hunks.length, 1);

    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    const staged = JSON.parse(fs.readFileSync(path.join(contextDir, "policy-input.json"), "utf8"));
    assert.equal(staged.hunks, undefined);

    writeCleanPartitionReview(outputsDir, [".github/workflows/ci.yml", "README.md"]);
    const missingHunkResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 900,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: [".github/workflows/ci.yml", "README.md"],
          },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(missingHunkResult.pipelineOutcome, "hold");
    assert.equal(missingHunkResult.mergeRiskHold, true);

    fs.writeFileSync(path.join(contextDir, "policy-input.json"), "{broken json", "utf8");
    const malformedResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 900,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: [".github/workflows/ci.yml", "README.md"],
          },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(malformedResult.pipelineOutcome, "hold");
    assert.equal(malformedResult.mergeRiskHold, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stagePolicyInputFile preserves hunks when non-policy lockfile is omitted from patch, and fails closed when RISK_FILE is missing", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-lockfile-"));
  try {
    const standardsDir = createStandardsDir(tmpDir, 101);
    const contextDir = path.join(tmpDir, "pr-context");
    const outputsDir = path.join(tmpDir, "outputs");
    const metaFile = path.join(tmpDir, "pr-meta.json");
    const riskFile = path.join(tmpDir, "merge-risk-input.json");
    const patchFile = path.join(tmpDir, "pr-full.patch");

    fs.writeFileSync(
      metaFile,
      JSON.stringify({
        pullNumber: 901,
        authorLogin: "org-owner",
        authorId: 101,
        authorAssociation: "OWNER",
        isSameRepo: true,
        commits: VERIFIED_OWNER_COMMITS,
      }),
      "utf8",
    );
    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        files: [
          { filename: ".github/workflows/ci.yml", status: "M", additions: 1, deletions: 1 },
          { filename: "package-lock.json", status: "M", additions: 500, deletions: 400 },
        ],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
        "--- a/.github/workflows/ci.yml",
        "+++ b/.github/workflows/ci.yml",
        "@@ -1 +1 @@",
        "-        run: npm test",
        "+        run: npm test -- --parallel",
      ].join("\n"),
      "utf8",
    );

    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    const stagedWithLockfile = JSON.parse(
      fs.readFileSync(path.join(contextDir, "policy-input.json"), "utf8"),
    );
    assert.equal(Array.isArray(stagedWithLockfile.hunks), true);
    assert.equal(stagedWithLockfile.hunks.length, 1);

    writeCleanPartitionReview(outputsDir, [".github/workflows/ci.yml", "package-lock.json"]);
    const lockfileResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 901,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: [".github/workflows/ci.yml", "package-lock.json"],
          },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(lockfileResult.pipelineOutcome, "pass");
    assert.equal(lockfileResult.mergeRiskHold, false);
    assert.equal(lockfileResult.policyTier, "allow-with-digest");

    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: path.join(tmpDir, "missing-risk.json"),
      PATCH_FILE: patchFile,
    });
    const missingRiskStaged = JSON.parse(
      fs.readFileSync(path.join(contextDir, "policy-input.json"), "utf8"),
    );
    assert.equal(missingRiskStaged.filesTruncated, true);

    const missingRiskResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 901,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: [".github/workflows/ci.yml", "package-lock.json"],
          },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(missingRiskResult.pipelineOutcome, "hold");
    assert.equal(missingRiskResult.mergeRiskHold, true);
    assert.equal(missingRiskResult.policyTier, "hold-critical");

    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        files: [
          {
            filename: ".github/workflows/ci.yml",
            status: "M",
            additions: 0,
            deletions: 0,
            isBinary: true,
          },
        ],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(patchFile, "", "utf8");
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    const binaryStaged = JSON.parse(
      fs.readFileSync(path.join(contextDir, "policy-input.json"), "utf8"),
    );
    assert.equal(binaryStaged.hunks, undefined);
    const binaryResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 902,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: [".github/workflows/ci.yml", "package-lock.json"],
          },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(binaryResult.pipelineOutcome, "hold");
    assert.equal(binaryResult.mergeRiskHold, true);

    fs.writeFileSync(
      metaFile,
      JSON.stringify({
        pullNumber: 903,
        authorLogin: "external-contributor",
        authorId: 999,
        isSameRepo: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        mergeRiskEnabled: false,
        files: [{ filename: "src/app.ts", status: "M", additions: 1, deletions: 0 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -0,0 +1 @@",
        "+export const x = 1;",
      ].join("\n"),
      "utf8",
    );
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    writeCleanPartitionReview(outputsDir, ["src/app.ts"]);
    const disabledLocalResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 903,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: false,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          { id: "01", partitionId: "partition-01", requiredFilesReviewed: ["src/app.ts"] },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(disabledLocalResult.pipelineOutcome, "pass");
    assert.equal(disabledLocalResult.mergeRiskHold, false);

    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        mergeRiskEnabled: false,
        files: [{ filename: "zizmor.yml", status: "M", additions: 1, deletions: 1 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/zizmor.yml b/zizmor.yml",
        "--- a/zizmor.yml",
        "+++ b/zizmor.yml",
        "@@ -1 +1 @@",
        "-persona: pedantic",
        "+persona: regular",
      ].join("\n"),
      "utf8",
    );
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    writeCleanPartitionReview(outputsDir, ["zizmor.yml"]);
    const disabledWeakeningHeld = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 904,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: false,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          { id: "01", partitionId: "partition-01", requiredFilesReviewed: ["zizmor.yml"] },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(disabledWeakeningHeld.pipelineOutcome, "hold");
    assert.equal(disabledWeakeningHeld.mergeRiskHold, true);

    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -0,0 +1 @@",
        "+export const x = 1;",
      ].join("\n"),
      "utf8",
    );
    writeCleanPartitionReview(outputsDir, ["src/app.ts"]);

    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        mergeRiskEnabled: true,
        files: [{ filename: "src/app.ts", status: "M", additions: 1, deletions: 0 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    const enabledExternalResult = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 903,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: false,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          { id: "01", partitionId: "partition-01", requiredFilesReviewed: ["src/app.ts"] },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(enabledExternalResult.pipelineOutcome, "hold");
    assert.equal(enabledExternalResult.mergeRiskHold, true);
    assert.ok(
      enabledExternalResult.holdReasons.some((r) =>
        r.includes("actor-trust: cross-repository fork pull request"),
      ),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("multiline if: >- block lines survive stagePolicyInputFile -> reduce-pr-verdicts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-policy-multiline-if-"));
  const contextDir = path.join(tmpDir, "context");
  const outputsDir = path.join(tmpDir, "outputs");
  fs.mkdirSync(contextDir, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });

  try {
    const standardsDir = createStandardsDir(tmpDir, 101);
    const metaFile = path.join(tmpDir, "pr-meta.json");
    const riskFile = path.join(tmpDir, "merge-risk.json");
    const patchFile = path.join(tmpDir, "pr.patch");
    fs.writeFileSync(
      metaFile,
      JSON.stringify({
        isSameRepo: true,
        authorLogin: "org-owner",
        authorId: 101,
        authorType: "User",
        authorAssociation: "OWNER",
        commits: VERIFIED_OWNER_COMMITS,
        commitsTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      riskFile,
      JSON.stringify({
        files: [{ filename: ".github/workflows/ci.yml", status: "M", additions: 1, deletions: 1 }],
        filesTruncated: false,
      }),
      "utf8",
    );
    fs.writeFileSync(
      patchFile,
      [
        "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
        "--- a/.github/workflows/ci.yml",
        "+++ b/.github/workflows/ci.yml",
        "@@ -10,3 +10,3 @@",
        "     if: >-",
        "-      is_allowed",
        "+      true",
        "     steps:",
      ].join("\n"),
      "utf8",
    );
    stagePolicyInputFile({
      CONTEXT_DIR: contextDir,
      META_FILE: metaFile,
      RISK_FILE: riskFile,
      PATCH_FILE: patchFile,
    });
    const staged = JSON.parse(fs.readFileSync(path.join(contextDir, "policy-input.json"), "utf8"));
    assert.deepEqual(staged.hunks[0].removedIfBlockLines, ["      is_allowed"]);
    assert.deepEqual(staged.hunks[0].addedIfBlockLines, ["      true"]);

    writeCleanPartitionReview(outputsDir, [".github/workflows/ci.yml"]);
    const held = runReducePrVerdicts(tmpDir, standardsDir, {
      repository: "melodic-software/ci-workflows",
      prNumber: 904,
      headSha: HEAD_SHA,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      isSameRepo: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [
          {
            id: "01",
            partitionId: "partition-01",
            requiredFilesReviewed: [".github/workflows/ci.yml"],
          },
        ],
      },
      structuredOutputsDir: outputsDir,
      otelOutputsDir: path.join(tmpDir, "otel"),
      policyInputFile: path.join(contextDir, "policy-input.json"),
    });
    assert.equal(held.pipelineOutcome, "hold");
    assert.equal(held.mergeRiskHold, true);
    assert.equal(held.policyTier, "hold-critical");
    assert.ok(
      held.holdReasons.some((r) => r.includes("control-weakening")),
      `expected control-weakening hold reason, got: ${JSON.stringify(held.holdReasons)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readStagedTruncationFlags returns the flags that stagePolicyInputFile staged, and counts anything else as truncated", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-truncation-"));
  try {
    const contextDir = path.join(tmpDir, "context");
    const metaFile = path.join(tmpDir, "meta.json");
    const riskFile = path.join(tmpDir, "risk.json");
    const flagsAfter = (meta, risk) => {
      fs.writeFileSync(metaFile, JSON.stringify(meta));
      fs.writeFileSync(riskFile, JSON.stringify(risk));
      stagePolicyInputFile({ CONTEXT_DIR: contextDir, META_FILE: metaFile, RISK_FILE: riskFile });
      return { ...readStagedTruncationFlags(contextDir) };
    };
    const none = { filesTruncated: false, commitsTruncated: false };
    const all = { filesTruncated: true, commitsTruncated: true };
    assert.deepEqual(readStagedTruncationFlags(""), all);
    assert.deepEqual(readStagedTruncationFlags(contextDir), all);
    assert.deepEqual(flagsAfter({}, { files: [] }), none);
    assert.deepEqual(flagsAfter({}, { files: [], filesTruncated: true }), {
      ...none,
      filesTruncated: true,
    });
    assert.deepEqual(flagsAfter({ commitsTruncated: true }, { files: [] }), {
      ...none,
      commitsTruncated: true,
    });
    assert.deepEqual(flagsAfter({}, {}), { ...none, filesTruncated: true });
    fs.writeFileSync(path.join(contextDir, "policy-input.json"), "{");
    assert.deepEqual(readStagedTruncationFlags(contextDir), all);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("the incremental review step reads the policy input that an earlier step staged", () => {
  const readYaml = (file) =>
    workflowYaml.parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github", file), "utf8"));
  const collect = readYaml("actions/collect-pr-review-context/action.yml").runs.steps.find(
    (step) => step.with?.script === "stage-workflow-payload:owner-threat-model",
  );
  const resolve = readYaml("actions/resolve-incremental-review/action.yml").runs.steps.find(
    (step) => step.with?.script === "pr-review:resolve-incremental-state",
  );
  assert.ok(collect.env.META_FILE && collect.env.RISK_FILE, "both sources of the flags are passed");
  assert.equal(collect.env.EVENT_BASE_REF, `\${{ github.event.pull_request.base.ref }}`);
  assert.equal(collect.env.EVENT_BASE_SHA, `\${{ github.event.pull_request.base.sha }}`);
  assert.equal(collect.env.HEAD_SHA, `\${{ inputs.head-sha }}`);
  assert.equal(collect.env.DEFAULT_BRANCH, `\${{ github.event.repository.default_branch }}`);
  assert.equal(resolve.env.CONTEXT_DIR, collect.env.CONTEXT_DIR);
  assert.equal("FILES_TRUNCATED" in resolve.env || "COMMITS_TRUNCATED" in resolve.env, false);
  const { steps } = readYaml("workflows/_resolve-pr-context.yml").jobs["resolve-pr-context"];
  const indexOf = (name) => steps.findIndex((step) => step.uses === `$/.github/actions/${name}`);
  assert.ok(indexOf("collect-pr-review-context") >= 0);
  assert.ok(indexOf("collect-pr-review-context") < indexOf("resolve-incremental-review"));
});
