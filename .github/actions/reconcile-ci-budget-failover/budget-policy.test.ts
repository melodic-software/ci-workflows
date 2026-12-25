import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import runnerRoles from "../../scripts/check-runner-roles.cjs";
import {
  assertSpilloverOnlyPatches,
  defaultPolicyPath,
  getPrimaryTier,
  loadFailoverPolicy,
  MAX_OVERFLOW_BUDGET_CAP_USD,
  PolicyValidationError,
  ProtectedRoleViolationError,
  validateFailoverPolicy,
} from "./policy.ts";
import { PROTECTED_HOSTED_ROLE_VARIABLES, SPILLOVER_ROLE_VARIABLES, TIER_KINDS } from "./types.ts";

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
      assert.equal(runnerRoles.ROLES.has(roleName), true, `expected ${roleName} in runner roles`);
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
});
