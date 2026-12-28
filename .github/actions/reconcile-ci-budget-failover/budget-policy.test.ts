import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import standardsCheckout from "../../scripts/standards-checkout-fixture.cjs";
import {
  assertSpilloverOnlyPatches,
  defaultPolicyPath,
  getPrimaryTier,
  loadFailoverPolicy,
  loadFailoverPolicyWithProvenance,
  MAX_OVERFLOW_BUDGET_CAP_USD,
  PolicyValidationError,
  ProtectedRoleViolationError,
  validateFailoverPolicy,
} from "./policy.ts";
import { PROTECTED_HOSTED_ROLE_VARIABLES, SPILLOVER_ROLE_VARIABLES, TIER_KINDS } from "./types.ts";

const { roles: RUNNER_ROLES } = standardsCheckout
  .loadStandardsEngine("components/runner-roles/check-runner-roles.mjs")
  .loadRunnerRolesCatalog();
const DEFAULT_POLICY = loadFailoverPolicy();
const MAX_PRIMARY_INCLUDED_BUDGET_USD = 300;

function readRawDefaultPolicy(): { tiers: Record<string, unknown>[] } {
  return JSON.parse(fs.readFileSync(defaultPolicyPath(), "utf8")) as {
    tiers: Record<string, unknown>[];
  };
}

describe("budget failover policy invariants", () => {
  test("schema and types allow exactly primary-budget, capped-overflow, and pause tiers", () => {
    assert.deepEqual(Object.values(TIER_KINDS), ["primary-budget", "capped-overflow", "pause"]);

    const schema = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, "runner-tiers.schema.json"), "utf8"),
    ) as { $defs: Record<string, { properties?: Record<string, unknown> }> };

    assert.deepEqual(
      Object.values(schema.$defs).flatMap((definition) => definition.properties?.kind ?? []),
      [{ const: "primary-budget" }, { const: "capped-overflow" }, { const: "pause" }],
    );
  });

  test("default runner-tiers.json enforces primary cap, capped overflow ceiling, and terminal pause", () => {
    const primary = getPrimaryTier(DEFAULT_POLICY);
    assert.equal(primary.id, "tier-0-ghec");
    assert.ok(primary.monthlyBudgetUsd <= MAX_PRIMARY_INCLUDED_BUDGET_USD);
    assert.ok(primary.tripPercent + primary.protectedReservePercent <= 100);

    assert.deepEqual(
      DEFAULT_POLICY.tiers.map((tier) => [tier.id, tier.kind]),
      [
        ["tier-0-ghec", "primary-budget"],
        ["tier-1-overflow", "capped-overflow"],
        ["pause", "pause"],
      ],
    );

    const overflowTiers = DEFAULT_POLICY.tiers.filter(
      (tier) => tier.kind === TIER_KINDS.CAPPED_OVERFLOW,
    );
    assert.equal(overflowTiers.length, 1);
    for (const tier of overflowTiers) {
      assert.ok(
        tier.monthlyBudgetCapUsd > 0 && tier.monthlyBudgetCapUsd <= MAX_OVERFLOW_BUDGET_CAP_USD,
      );
      assert.ok(tier.tripUsd > 0 && tier.tripUsd < tier.monthlyBudgetCapUsd);
      assert.equal(tier.monthlyBudgetCapUsd, 50);
      assert.equal(tier.tripUsd, 40);
      assert.equal(tier.providerHardCutoffRequired, true);
      assert.equal(tier.meterAdapter, "ubicloud-invoice");
      assert.equal(tier.trustBoundary, "soc2-ephemeral-vm-spillover");
      assert.deepEqual(tier.roleTargets, {
        RUNNER_ROLE_LIGHT: "ubicloud-standard-2",
        RUNNER_ROLE_BUILD: "ubicloud-standard-2",
        RUNNER_ROLE_AGENT: "ubicloud-standard-2",
      });
    }

    const terminal = DEFAULT_POLICY.tiers.at(-1);
    assert.equal(terminal?.kind, TIER_KINDS.PAUSE);
  });

  test("Tier 0 defaults pin valid GitHub-hosted Ubuntu labels for every spillover role", () => {
    const githubUbuntuLabel = /^ubuntu-(?:slim|\d+\.\d+(?:-arm)?)$/u;
    const roleTargets = getPrimaryTier(DEFAULT_POLICY).roleTargets;

    for (const variable of SPILLOVER_ROLE_VARIABLES) {
      const roleName = variable.replace("RUNNER_ROLE_", "");
      assert.equal(RUNNER_ROLES.has(roleName), true, `expected ${roleName} in runner roles`);
      assert.match(roleTargets[variable], githubUbuntuLabel);
    }

    assert.deepEqual(roleTargets, {
      RUNNER_ROLE_LIGHT: "ubuntu-slim",
      RUNNER_ROLE_BUILD: "ubuntu-24.04-arm",
      RUNNER_ROLE_AGENT: "ubuntu-24.04-arm",
    });
  });

  test("rejects uncapped pay-as-you-go tiers, excessive caps, bad trip thresholds, and unknown kinds", () => {
    const baseOverflow = {
      id: "tier-1-test",
      displayName: "Test Overflow",
      kind: "capped-overflow",
      meterAdapter: "ubicloud-invoice",
      monthlyBudgetCapUsd: 50,
      tripUsd: 40,
      providerHardCutoffRequired: true,
      trustBoundary: "soc2-ephemeral-vm-spillover",
      roleTargets: {
        RUNNER_ROLE_LIGHT: "ubicloud-standard-2",
        RUNNER_ROLE_BUILD: "ubicloud-standard-2",
        RUNNER_ROLE_AGENT: "ubicloud-standard-2",
      },
    };

    const invalidCases: ReadonlyArray<readonly [Record<string, unknown>, RegExp]> = [
      [{ ...baseOverflow, providerHardCutoffRequired: false }, /providerHardCutoffRequired/u],
      [
        (() => {
          const { providerHardCutoffRequired: _omitted, ...rest } = baseOverflow;
          return rest;
        })(),
        /providerHardCutoffRequired/u,
      ],
      [{ ...baseOverflow, monthlyBudgetCapUsd: 101 }, /monthlyBudgetCapUsd/u],
      [{ ...baseOverflow, monthlyBudgetCapUsd: 0 }, /monthlyBudgetCapUsd/u],
      [{ ...baseOverflow, tripUsd: 50 }, /tripUsd/u],
      [{ ...baseOverflow, tripUsd: 60 }, /tripUsd/u],
      [{ ...baseOverflow, meterAdapter: "aws-cur" }, /meterAdapter/u],
      [{ ...baseOverflow, trustBoundary: "full-org-secrets" }, /trustBoundary/u],
      [
        {
          id: "paid-overflow",
          displayName: "Uncapped Paid",
          kind: "paid-metered",
          ratePerMinuteUsd: 0.008,
          roleTargets: baseOverflow.roleTargets,
        },
        /is not a supported tier kind/u,
      ],
      [
        {
          id: "free-overflow",
          displayName: "Free Minutes",
          kind: "free-minutes",
          freeMinutesCap: 3000,
          roleTargets: baseOverflow.roleTargets,
        },
        /is not a supported tier kind/u,
      ],
    ];

    for (const [tier, expectedMessage] of invalidCases) {
      const raw = readRawDefaultPolicy();
      raw.tiers.splice(1, 1, tier);
      assert.throws(() => validateFailoverPolicy(raw), PolicyValidationError);
      assert.throws(() => validateFailoverPolicy(raw), expectedMessage);
    }

    const withTwoOverflows = readRawDefaultPolicy();
    withTwoOverflows.tiers.splice(2, 0, {
      ...baseOverflow,
      id: "tier-2-overflow",
      displayName: "Second Overflow",
    });
    assert.throws(
      () => validateFailoverPolicy(withTwoOverflows),
      /at most 1 capped-overflow tier/u,
    );
  });

  test("RUNNER_ROLE_HOSTED_* can never appear in roleTargets or patches", () => {
    for (const hostedRole of [...PROTECTED_HOSTED_ROLE_VARIABLES, "RUNNER_ROLE_HOSTED_CUSTOM"]) {
      const raw = readRawDefaultPolicy();
      const overflowTier = raw.tiers[1] as {
        roleTargets: Record<string, string>;
      };
      overflowTier.roleTargets[hostedRole] = "ubicloud-standard-2";
      assert.throws(() => validateFailoverPolicy(raw), ProtectedRoleViolationError);

      assert.throws(
        () =>
          assertSpilloverOnlyPatches([
            {
              variable: hostedRole,
              previousValue: "ubuntu-slim",
              nextValue: "ubicloud-standard-2",
            },
          ]),
        ProtectedRoleViolationError,
      );
    }
  });

  test("loadFailoverPolicyWithProvenance computes exact SHA-256 for default and external policy-path", (t) => {
    const defaultBytes = fs.readFileSync(defaultPolicyPath());
    const expectedDefaultSha = crypto.createHash("sha256").update(defaultBytes).digest("hex");

    const defaultLoaded = loadFailoverPolicyWithProvenance();
    assert.equal(defaultLoaded.provenance.source, "default");
    assert.equal(defaultLoaded.provenance.policyPath, "runner-tiers.json");
    assert.equal(defaultLoaded.provenance.sha256, expectedDefaultSha);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-external-policy-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const externalPath = path.join(tempDir, "custom-runner-tiers.json");
    const customPolicy = readRawDefaultPolicy();
    const firstTier = customPolicy.tiers[0];
    assert.ok(firstTier !== undefined);
    firstTier.monthlyBudgetUsd = 240;
    const rawExternal = `${JSON.stringify(customPolicy, null, 2)}\n`;
    fs.writeFileSync(externalPath, rawExternal, "utf8");
    const expectedExternalSha = crypto
      .createHash("sha256")
      .update(Buffer.from(rawExternal, "utf8"))
      .digest("hex");

    const sut = loadFailoverPolicyWithProvenance(externalPath);
    assert.equal(getPrimaryTier(sut.policy).monthlyBudgetUsd, 240);
    assert.equal(sut.provenance.source, "external");
    assert.equal(sut.provenance.policyPath, externalPath);
    assert.equal(sut.provenance.sha256, expectedExternalSha);
    assert.notEqual(sut.provenance.sha256, expectedDefaultSha);
  });

  test("explicit policy-path fails closed when missing, whitespace-only, malformed JSON, or invalid schema", (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-invalid-policy-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const missingPath = path.join(tempDir, "does-not-exist.json");
    const malformedJsonPath = path.join(tempDir, "malformed.json");
    const invalidPolicyPath = path.join(tempDir, "invalid.json");
    fs.writeFileSync(malformedJsonPath, "{not valid json", "utf8");
    fs.writeFileSync(invalidPolicyPath, JSON.stringify({ schemaVersion: 999 }), "utf8");

    assert.throws(
      () => loadFailoverPolicyWithProvenance("   "),
      (error: unknown) =>
        error instanceof PolicyValidationError && /non-empty file path/u.test(error.message),
    );
    assert.throws(
      () => loadFailoverPolicyWithProvenance(missingPath),
      (error: unknown) =>
        error instanceof PolicyValidationError &&
        /Failed to read explicit policy-path/u.test(error.message) &&
        /no fallback/u.test(error.message),
    );
    assert.throws(
      () => loadFailoverPolicyWithProvenance(malformedJsonPath),
      (error: unknown) =>
        error instanceof PolicyValidationError &&
        /Invalid JSON in explicit policy-path/u.test(error.message),
    );
    assert.throws(
      () => loadFailoverPolicyWithProvenance(invalidPolicyPath),
      (error: unknown) =>
        error instanceof PolicyValidationError && /schemaVersion must equal 1/u.test(error.message),
    );
  });

  test("action.yml preserves the 7 contracted inputs, exposes provenance outputs, and on-ci-budget-failover.yml omits private boundary inputs", () => {
    const actionYaml = fs.readFileSync(path.join(import.meta.dirname, "action.yml"), "utf8");
    const inputsSection = /^inputs:\n((?: {2}.*\n|\n)*)/mu.exec(actionYaml)?.[1] ?? "";
    const inputNames = [...inputsSection.matchAll(/^ {2}([a-z0-9-]+):/gmu)].map(
      (match) => match[1],
    );
    assert.ok(inputNames.length <= 7, `action.yml has ${inputNames.length} inputs (max 7)`);
    assert.deepEqual(inputNames, [
      "dry-run",
      "target-tier",
      "organization",
      "token",
      "billing-token",
      "overflow-meter-token",
      "options-json",
    ]);
    assert.match(actionYaml, /REPO_OVERRIDE_TOKEN/u);
    assert.match(actionYaml, /policy-path/u);
    assert.doesNotMatch(actionYaml, /^\s+REPO_OVERRIDE_TOKEN:/mu);
    assert.doesNotMatch(actionYaml, /^\s+POLICY_PATH:/mu);
    assert.match(actionYaml, /policy-source:\n[\s\S]*steps\.reconcile\.outputs\.policy-source/u);
    assert.match(actionYaml, /policy-sha256:\n[\s\S]*steps\.reconcile\.outputs\.policy-sha256/u);

    const publicWorkflowPath = path.resolve(
      import.meta.dirname,
      "../../workflows/on-ci-budget-failover.yml",
    );
    const publicWorkflow = fs.readFileSync(publicWorkflowPath, "utf8");
    assert.doesNotMatch(publicWorkflow, /policy-path|POLICY_PATH/u);
    assert.doesNotMatch(publicWorkflow, /repo-override-token|REPO_OVERRIDE_TOKEN/u);
  });
});
