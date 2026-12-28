import assert from "node:assert/strict";
import test from "node:test";

import { evaluateActorTrust, evaluateBlastRadius, evaluateChangeDirection } from "./index.ts";

test("evaluateActorTrust separates fork, verified/unverified Dependabot, org bots, and trusted owners", () => {
  assert.equal(
    evaluateActorTrust({ isSameRepo: false, authorLogin: "owner", authorAssociation: "OWNER" })
      .level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "dependabot[bot]",
      dependabotCommitsVerified: true,
    }).level,
    "verified-dependabot",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "dependabot[bot]",
      dependabotCommitsVerified: false,
    }).level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "melodic-standards-sync[bot]",
      authorIsBot: true,
    }).level,
    "org-automation-bot",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "maintainer",
      authorId: 42,
      trustedOwnerIds: [42],
    }).level,
    "trusted-owner",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "melodic-ai",
      authorIsBot: false,
    }).level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "melodic-ai[bot]",
      authorIsBot: false,
    }).level,
    "untrusted-external",
  );
  assert.equal(
    evaluateActorTrust({
      isSameRepo: true,
      authorLogin: "random-contributor",
      authorAssociation: "CONTRIBUTOR",
    }).level,
    "untrusted-external",
  );
});

test("evaluateChangeDirection distinguishes weakening/widening from hardening, cron cuts, and neutral edits", () => {
  const zizmorWeakening = evaluateChangeDirection({
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: pedantic"],
        addedLines: ["persona: regular"],
      },
    ],
  });
  assert.equal(zizmorWeakening.direction, "control-weakening");

  const zizmorAuditorLoosened = evaluateChangeDirection({
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: auditor"],
        addedLines: ["persona: pedantic"],
      },
    ],
  });
  assert.equal(zizmorAuditorLoosened.direction, "control-weakening");

  const zizmorTightenedToAuditor = evaluateChangeDirection({
    files: [{ filename: ".github/zizmor.yml" }],
    hunks: [
      {
        filename: ".github/zizmor.yml",
        removedLines: ["persona: pedantic"],
        addedLines: ["persona: auditor"],
      },
    ],
  });
  assert.equal(zizmorTightenedToAuditor.direction, "control-hardening");

  const inlineTriggerAndChecksWrite = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["on: [push, workflow_run]", "  checks: write"],
      },
    ],
  });
  assert.equal(inlineTriggerAndChecksWrite.direction, "permission-widening");

  const workflowWidening = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["  id-token: write"],
      },
    ],
  });
  assert.equal(workflowWidening.direction, "permission-widening");

  const unpinnedAction = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
    hunks: [
      {
        filename: ".github/workflows/ci.yml",
        removedLines: [],
        addedLines: ["      - uses: some-org/some-action@v2"],
      },
    ],
  });
  assert.equal(unpinnedAction.direction, "permission-widening");

  const cronReduction = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/maintenance-run-review-evals.yml" }],
    hunks: [
      {
        filename: ".github/workflows/maintenance-run-review-evals.yml",
        removedLines: ["    - cron: '0 6 * * 1'"],
        addedLines: ["    - cron: '0 6 1 * *'"],
        documents: {
          base: { on: { schedule: [{ cron: "0 6 * * 1" }] } },
          head: { on: { schedule: [{ cron: "0 6 1 * *" }] } },
        },
      },
    ],
  });
  assert.equal(cronReduction.direction, "control-hardening");

  const secretRedactionHardening = evaluateChangeDirection({
    files: [{ filename: "packages/automation-core/src/shared/runtime/token-redaction.ts" }],
    hunks: [
      {
        filename: "packages/automation-core/src/shared/runtime/token-redaction.ts",
        removedLines: [],
        addedLines: ["const REDACT_AZURE_PATTERN = /~8Q~/gu;"],
      },
    ],
  });
  assert.equal(secretRedactionHardening.direction, "control-hardening");

  const mixedCron = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/maintenance-run-review-evals.yml" }],
    hunks: [
      {
        filename: ".github/workflows/maintenance-run-review-evals.yml",
        removedLines: ["    - cron: '0 6 * * 1'", "    - cron: '0 7 * * 2'"],
        addedLines: ["    - cron: '0 6 1 * *'", "    - cron: '* * * * *'"],
      },
    ],
  });
  assert.equal(mixedCron.direction, "cost-increasing");

  const terraformResource = evaluateChangeDirection({
    files: [{ filename: "infra/main.tf" }],
    hunks: [
      {
        filename: "infra/main.tf",
        removedLines: [],
        addedLines: ['resource "azurerm_kubernetes_cluster" "main" {'],
      },
    ],
  });
  assert.equal(terraformResource.direction, "cost-increasing");

  const bicepResource = evaluateChangeDirection({
    files: [{ filename: "infra/main.bicep" }],
    hunks: [
      {
        filename: "infra/main.bicep",
        removedLines: [],
        addedLines: [
          "resource cluster 'Microsoft.ContainerService/managedClusters@2024-01-01' = {",
        ],
      },
    ],
  });
  assert.equal(bicepResource.direction, "cost-increasing");

  const pulumiResource = evaluateChangeDirection({
    files: [{ filename: "infra/BrokerStack.cs" }],
    hunks: [
      {
        filename: "infra/BrokerStack.cs",
        removedLines: [],
        addedLines: ['var cluster = new Azure.Cluster("prod");'],
      },
    ],
  });
  assert.equal(pulumiResource.direction, "cost-increasing");

  const missingHunks = evaluateChangeDirection({
    files: [{ filename: ".github/workflows/ci.yml" }],
  });
  assert.equal(missingHunks.direction, "unknown");

  const neutralTestCmd = evaluateChangeDirection({
    files: [{ filename: "automation.json" }],
    hunks: [
      {
        filename: "automation.json",
        removedLines: ['  "affectedTestCommand": "dotnet test"'],
        addedLines: ['  "affectedTestCommand": "dotnet run --project tests"'],
      },
    ],
  });
  assert.equal(neutralTestCmd.direction, "neutral-or-docs");
});

test("evaluateBlastRadius classifies local, CI digest, trust-root, and live-prod paths including renames", () => {
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "src/helper.ts" }] }).radius,
    "reversible-local",
  );
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "automation.json" }] }).radius,
    "reversible-ci",
  );
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "docs/review/policy.md" }] }).radius,
    "trust-root-control-plane",
  );
  assert.equal(
    evaluateBlastRadius({
      files: [{ filename: "docs/old.txt", oldFilename: ".github/CODEOWNERS", status: "R100" }],
    }).radius,
    "irreversible-live-prod",
  );
  assert.equal(
    evaluateBlastRadius({
      files: [{ filename: "docs/copy.txt", oldFilename: ".github/CODEOWNERS", status: "C100" }],
    }).radius,
    "reversible-local",
  );
  assert.equal(
    evaluateBlastRadius({ files: [{ filename: "tailscale/policy.hujson" }] }).radius,
    "irreversible-live-prod",
  );
});
