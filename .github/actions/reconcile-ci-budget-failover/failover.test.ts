import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
  aggregatePrivateActionsBilling,
  buildSimulatedBillingSummary,
  computeElapsedDaysInMonth,
  extrapolateMonthlySpend,
  RepositoryVisibilityLookupMissingError,
} from "./billing.ts";
import { type CliDependencies, main, parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import {
  defaultPolicyPath,
  findTierById,
  getPrimaryTier,
  isProtectedHostedRoleVariable,
  isSpilloverRoleVariable,
  loadFailoverPolicy,
  PolicyValidationError,
  ProtectedRoleViolationError,
  validateFailoverPolicy,
} from "./policy.ts";
import { buildRequeueKey, findSpendingLimitAnnotation, planFreshEventRequeues } from "./requeue.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import { renderFailoverStepSummary, serializeGitHubOutputs } from "./summary.ts";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  type BillingSnapshot,
  type CasualtyRunCandidate,
  type FailoverPolicy,
  type OverflowBillingSnapshot,
  PROTECTED_HOSTED_ROLE_VARIABLES,
  REQUEUE_METHOD,
  REQUEUE_SKIP_REASONS,
  SPILLOVER_ROLE_VARIABLES,
  type SpilloverRoleVariable,
  TRANSITION_REASONS,
} from "./types.ts";

const DEFAULT_POLICY: FailoverPolicy = loadFailoverPolicy();
const MID_MONTH_UTC = new Date("2026-06-15T12:00:00Z");
const MONTH_START_UTC = new Date("2026-07-01T00:05:00Z");

const TIER_0_ID = "tier-0-ghec";
const TIER_1_ID = "tier-1-overflow";
const PAUSE_ID = "pause";

function tierRoleValues(tierId: string): Record<SpilloverRoleVariable, string> {
  const tier = findTierById(DEFAULT_POLICY, tierId);
  assert.ok(tier, `expected tier ${tierId}`);
  return { ...tier.roleTargets };
}

function simulatedSnapshot(spendUsd: number, utcNow = MID_MONTH_UTC): BillingSnapshot {
  return {
    ok: true,
    summary: buildSimulatedBillingSummary(spendUsd, DEFAULT_POLICY, utcNow),
  };
}

function overflowConfigured(spendUsd: number): OverflowBillingSnapshot {
  return {
    ok: true,
    configured: true,
    spendUsd,
    source: "ubicloud-invoice",
  };
}

function overflowUnconfigured(): OverflowBillingSnapshot {
  return {
    ok: true,
    configured: false,
    spendUsd: null,
    source: "ubicloud-invoice",
  };
}

type TransitionInput = Parameters<typeof evaluateFailoverTransition>[0];

function evaluate(
  currentTierId: string,
  input: Partial<TransitionInput> & Pick<TransitionInput, "billing">,
) {
  return evaluateFailoverTransition({
    policy: DEFAULT_POLICY,
    currentTierId,
    currentRoleValues: tierRoleValues(currentTierId),
    utcNow: MID_MONTH_UTC,
    ...input,
  });
}

function fakeDeps(overrides: Partial<CliDependencies> = {}) {
  let applyCalled = 0;
  let overflowReadCalled = 0;
  const deps: CliDependencies = {
    variableStore: {
      scope: "organization",
      targetLabel: "melodic-software",
      async readRunnerState() {
        return { roleValues: tierRoleValues(TIER_0_ID) };
      },
      async applySpilloverPatches() {
        applyCalled += 1;
        return 3;
      },
    },
    primaryMeter: {
      async readPrimaryBilling(policy, utcNow) {
        return {
          ok: true,
          summary: buildSimulatedBillingSummary(0, policy, utcNow),
        };
      },
    },
    overflowMeter: {
      adapterId: "ubicloud-invoice",
      async readOverflowBilling() {
        overflowReadCalled += 1;
        return overflowUnconfigured();
      },
    },
    workflowDispatcher: {
      async dispatchFreshWorkflow() {},
    },
    ...overrides,
  };
  return {
    deps,
    applied: () => applyCalled,
    overflowReads: () => overflowReadCalled,
  };
}

const LIVE_ENV = {
  DRY_RUN: "false",
  ENTERPRISE_SLUG: "melodic-ent",
  ORGANIZATION_NAME: "melodic-software",
  UTC_NOW: MID_MONTH_UTC.toISOString(),
};

describe("policy loading and HOSTED_* immutability validation", () => {
  test("loads default runner-tiers.json and matches the 3-tier ladder", () => {
    assert.equal(fs.existsSync(defaultPolicyPath()), true);
    const primary = getPrimaryTier(DEFAULT_POLICY);
    assert.equal(primary.id, TIER_0_ID);
    assert.equal(primary.monthlyBudgetUsd, 300);
    assert.equal(primary.tripPercent, 85);
    assert.equal(primary.hardAlertPercent, 92);
    assert.equal(primary.protectedReservePercent, 15);
    assert.partialDeepStrictEqual(findTierById(DEFAULT_POLICY, TIER_1_ID), {
      monthlyBudgetCapUsd: 50,
      tripUsd: 40,
    });
    assert.deepEqual(
      DEFAULT_POLICY.tiers.map((tier) => tier.id),
      [TIER_0_ID, TIER_1_ID, PAUSE_ID],
    );
  });

  test("rejects any policy attempting to target RUNNER_ROLE_HOSTED_* variables", () => {
    const raw = JSON.parse(fs.readFileSync(defaultPolicyPath(), "utf8")) as {
      tiers: Array<{ roleTargets: Record<string, string> }>;
    };
    const [firstTier] = raw.tiers;
    assert.ok(firstTier);
    firstTier.roleTargets.RUNNER_ROLE_HOSTED_LIGHT = "external-runner";

    assert.throws(() => validateFailoverPolicy(raw), ProtectedRoleViolationError);
  });

  test("isProtectedHostedRoleVariable and isSpilloverRoleVariable classify role prefixes", () => {
    for (const hostedRole of PROTECTED_HOSTED_ROLE_VARIABLES) {
      assert.equal(isProtectedHostedRoleVariable(hostedRole), true);
      assert.equal(isSpilloverRoleVariable(hostedRole), false);
    }
    assert.equal(isProtectedHostedRoleVariable("RUNNER_ROLE_HOSTED_CUSTOM"), true);
    assert.equal(isSpilloverRoleVariable("RUNNER_ROLE_LIGHT"), true);
  });

  test("rejects a reserve, alert, projection or requeue limit outside its bounds", () => {
    const raw = JSON.parse(fs.readFileSync(defaultPolicyPath(), "utf8"));
    const [primary, ...rest] = raw.tiers;
    const withPrimary = (change: Record<string, number>) => ({
      ...raw,
      tiers: [{ ...primary, ...change }, ...rest],
    });
    const cases: ReadonlyArray<readonly [unknown, RegExp]> = [
      [withPrimary({ protectedReservePercent: 20 }), /protectedReservePercent/u],
      [withPrimary({ hardAlertPercent: 85 }), /hardAlertPercent/u],
      [{ ...raw, extrapolationDays: 32 }, /extrapolationDays/u],
      [{ ...raw, extrapolationDays: 0 }, /extrapolationDays/u],
      [{ ...raw, maxRequeuesPerRunKey: 6 }, /maxRequeuesPerRunKey/u],
      [{ ...raw, maxRequeuesPerRunKey: 0.5 }, /maxRequeuesPerRunKey/u],
    ];
    for (const [policy, message] of cases) {
      assert.throws(() => validateFailoverPolicy(policy), message);
    }
  });

  test("rejects malformed policies with PolicyValidationError", () => {
    assert.throws(() => validateFailoverPolicy(null), PolicyValidationError);
    assert.throws(() => validateFailoverPolicy({ schemaVersion: 99 }), PolicyValidationError);
  });
});

describe("itemized enterprise billing aggregator", () => {
  test("tracks included allowance spend from grossAmount even when netAmount == 0", () => {
    const payload = {
      usageItems: [
        {
          product: "Actions",
          quantity: 1000,
          unitType: "Minutes",
          grossAmount: 120.5,
          discountAmount: 120.5,
          netAmount: 0,
          repositoryName: "private-core",
          repositoryVisibility: "private",
        },
        {
          product: "Actions",
          quantity: 500,
          unitType: "Minutes",
          grossAmount: 134.5,
          discountAmount: 134.5,
          netAmount: 0,
          repositoryName: "private-api",
        },
        {
          product: "Actions",
          quantity: 4000,
          unitType: "Minutes",
          grossAmount: 779.41,
          discountAmount: 779.41,
          netAmount: 0,
          repositoryName: "public-oss",
          repositoryVisibility: "public",
        },
        {
          product: "Packages",
          quantity: 50,
          unitType: "GB",
          grossAmount: 25,
          netAmount: 25,
          repositoryName: "private-core",
          repositoryVisibility: "private",
        },
      ],
    };

    const summary = aggregatePrivateActionsBilling(payload, {
      policy: DEFAULT_POLICY,
      utcNow: MID_MONTH_UTC,
      repositoryVisibilityByName: { "private-api": "private" },
    });

    assert.equal(summary.privateSpendUsd, 255);
    assert.equal(summary.privateNetOverageUsd, 0);
    assert.equal(summary.privateMinutes, 1500);
    assert.equal(summary.privateRowCount, 2);
    assert.equal(summary.publicExcludedRowCount, 1);
    assert.equal(summary.nonActionsExcludedRowCount, 1);
    assert.equal(summary.utilizationPercent, 85);
    assert.equal(summary.remainingBudgetUsd, 45);
    assert.equal(summary.elapsedDaysInMonth, 15);
    assert.equal(summary.projected30DaySpendUsd, 510);
    assert.deepEqual(summary.spendByRepository, {
      "private-core": 120.5,
      "private-api": 134.5,
    });
  });

  test("counts a repository that GitHub no longer lists as private, and refuses to guess without any list", () => {
    const payload = {
      usageItems: [
        {
          product: "Actions",
          quantity: 500,
          unitType: "Minutes",
          grossAmount: 40,
          discountAmount: 40,
          netAmount: 0,
          repositoryName: "mystery-repo",
        },
      ],
    };

    const summary = aggregatePrivateActionsBilling(payload, {
      policy: DEFAULT_POLICY,
      utcNow: MID_MONTH_UTC,
      repositoryVisibilityByName: { "known-public": "public" },
    });
    assert.equal(summary.privateSpendUsd, 40);
    assert.deepEqual(summary.unresolvedRepositories, ["mystery-repo"]);

    for (const repositoryVisibilityByName of [undefined, {}]) {
      assert.throws(
        () =>
          aggregatePrivateActionsBilling(payload, {
            policy: DEFAULT_POLICY,
            utcNow: MID_MONTH_UTC,
            repositoryVisibilityByName,
          }),
        RepositoryVisibilityLookupMissingError,
      );
    }
  });

  test("computeElapsedDaysInMonth and extrapolateMonthlySpend clamp day 1 safely", () => {
    assert.equal(computeElapsedDaysInMonth(MONTH_START_UTC), 1);
    assert.equal(extrapolateMonthlySpend(10, 1, 30), 300);
  });

  test("computes rolling 7-day projection honestly for mid-month migration and quiet days", () => {
    const midMonthStart = aggregatePrivateActionsBilling(
      {
        usageItems: [
          {
            date: "2026-12-21T00:00:00Z",
            product: "Actions",
            quantity: 100,
            unitType: "Minutes",
            grossAmount: 0.25,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
          {
            date: "2026-12-23T00:00:00Z",
            product: "Actions",
            quantity: 10000,
            unitType: "Minutes",
            grossAmount: 50,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
          {
            date: "2026-12-25T12:00:00Z",
            product: "Actions",
            quantity: 2000,
            unitType: "Minutes",
            grossAmount: 9.75,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
        ],
      },
      {
        policy: DEFAULT_POLICY,
        utcNow: new Date("2026-12-25T18:00:00Z"),
      },
    );

    assert.equal(midMonthStart.projected30DaySpendUsd, 72);
    assert.equal(midMonthStart.rolling7DayWindowDays, 5);
    assert.equal(midMonthStart.rolling7DaySpendUsd, 60);
    assert.equal(midMonthStart.rolling7DayProjected30DaySpendUsd, 360);

    const steadyMonth = aggregatePrivateActionsBilling(
      {
        usageItems: [
          {
            date: "2026-06-01T00:00:00Z",
            product: "Actions",
            quantity: 500,
            unitType: "Minutes",
            grossAmount: 100,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
          {
            date: "2026-06-10T00:00:00Z",
            product: "Actions",
            quantity: 500,
            unitType: "Minutes",
            grossAmount: 14,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
          {
            date: "2026-06-12T00:00:00Z",
            product: "Actions",
            quantity: 500,
            unitType: "Minutes",
            grossAmount: 21,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
        ],
      },
      {
        policy: DEFAULT_POLICY,
        utcNow: MID_MONTH_UTC,
      },
    );

    assert.equal(steadyMonth.rolling7DayWindowDays, 7);
    assert.equal(steadyMonth.rolling7DaySpendUsd, 35);
    assert.equal(steadyMonth.rolling7DayProjected30DaySpendUsd, 150);

    const simulated = buildSimulatedBillingSummary(120, DEFAULT_POLICY, MID_MONTH_UTC);
    assert.equal(simulated.rolling7DayWindowDays, null);
    assert.equal(simulated.rolling7DaySpendUsd, null);
    assert.equal(simulated.rolling7DayProjected30DaySpendUsd, null);

    const decision = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: "tier-0-ghec",
      currentRoleValues: {},
      utcNow: new Date("2026-12-25T18:00:00Z"),
      billing: { ok: true, summary: midMonthStart },
    });
    assert.equal(decision.metrics.rolling7DayWindowDays, 5);
    assert.equal(decision.metrics.rolling7DaySpendUsd, 60);
    assert.equal(decision.metrics.rolling7DayProjected30DaySpendUsd, 360);

    const summaryCtx = {
      decision,
      requeuePlan: planFreshEventRequeues([], { maxRequeuesPerRunKey: 1 }),
      dryRun: true,
      appliedPatchCount: 0,
      dispatchedRequeueCount: 0,
    };
    const markdown = renderFailoverStepSummary(summaryCtx);
    assert.match(
      markdown,
      /Rolling 7-Day Projected 30-Day Spend \(MTD-bounded\)\*\*: \$360\.00 \(\$60\.00 over 5d\)/u,
    );
    const outputs = serializeGitHubOutputs(summaryCtx);
    assert.match(outputs, /^rolling-7d-projected-30d-usd=360$/mu);

    const earlyMonth = aggregatePrivateActionsBilling(
      {
        usageItems: [
          {
            date: "2026-07-04T00:00:00Z",
            product: "Actions",
            quantity: 500,
            unitType: "Minutes",
            grossAmount: 20,
            netAmount: 0,
            repositoryName: "private-core",
            repositoryVisibility: "private",
          },
        ],
      },
      {
        policy: DEFAULT_POLICY,
        utcNow: new Date("2026-07-05T12:00:00Z"),
      },
    );
    assert.equal(earlyMonth.rolling7DayWindowDays, 2);
    assert.equal(earlyMonth.rolling7DaySpendUsd, 20);
    assert.equal(earlyMonth.rolling7DayProjected30DaySpendUsd, 300);
  });
});

describe("deterministic 3-tier failover state machine", () => {
  test("stays steady on Tier 0 at 84% spend ($252 / $300)", () => {
    const decision = evaluate(TIER_0_ID, {
      billing: simulatedSnapshot(252),
    });

    assert.equal(decision.nextTierId, TIER_0_ID);
    assert.equal(decision.changed, false);
    assert.equal(decision.reason, TRANSITION_REASONS.STEADY);
    assert.deepEqual(decision.patches, []);
    assert.deepEqual(decision.alerts, []);
    assert.equal(decision.hostedRolesUntouched, true);
  });

  test("transitions Tier 0 -> Ubicloud overflow at 85% spend ($255 / $300) when overflow is under cap", () => {
    const decision = evaluate(TIER_0_ID, {
      billing: simulatedSnapshot(255),
      overflowBilling: overflowConfigured(12),
    });

    assert.equal(decision.nextTierId, TIER_1_ID);
    assert.equal(decision.changed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.BUDGET_THRESHOLD_TRIPPED);
    assert.deepEqual(
      decision.patches.map((patch) => [patch.variable, patch.nextValue]),
      SPILLOVER_ROLE_VARIABLES.map((variable) => [variable, "ubicloud-standard-2"]),
    );
    assert.equal(
      decision.alerts.some((a) => a.code === ALERT_CODES.PRIMARY_BUDGET_TRIPPED),
      true,
    );
    assert.equal(decision.metrics.overflowSpendUsd, 12);
    assert.equal(decision.hostedRolesUntouched, true);
  });

  test("cascades Tier 0 -> Ubicloud -> Pause in one pass when GHEC >= 85% and overflow >= $40", () => {
    const decision = evaluate(TIER_0_ID, {
      billing: simulatedSnapshot(260),
      overflowBilling: overflowConfigured(40),
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    assert.equal(decision.changed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED);
    assert.deepEqual(decision.patches, []);
    assert.deepEqual(
      decision.alerts.map((alert) => alert.code),
      [
        ALERT_CODES.PRIMARY_BUDGET_TRIPPED,
        ALERT_CODES.OVERFLOW_CAP_TRIPPED,
        ALERT_CODES.NON_SECRET_ROLES_PAUSED,
      ],
    );
  });

  test("stays on Ubicloud overflow at $39.99 and transitions to Pause when overflow spend reaches $40 trip", () => {
    const belowTrip = evaluate(TIER_1_ID, {
      billing: simulatedSnapshot(265),
      overflowBilling: overflowConfigured(39.99),
    });

    assert.equal(belowTrip.nextTierId, TIER_1_ID);
    assert.equal(belowTrip.changed, false);
    assert.equal(belowTrip.reason, TRANSITION_REASONS.STEADY);
    assert.deepEqual(belowTrip.patches, []);
    assert.deepEqual(belowTrip.alerts, []);

    const decision = evaluate(TIER_1_ID, {
      billing: simulatedSnapshot(265),
      overflowBilling: overflowConfigured(40),
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    assert.equal(decision.changed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED);
    assert.equal(
      decision.alerts.some((a) => a.code === ALERT_CODES.OVERFLOW_CAP_TRIPPED),
      true,
    );
    assert.equal(
      decision.alerts.some((a) => a.code === ALERT_CODES.NON_SECRET_ROLES_PAUSED),
      true,
    );
  });

  test("Tier 0 (>= 85%) with overflow meter API error holds Tier 0 with CRITICAL alert", () => {
    const decision = evaluate(TIER_0_ID, {
      billing: simulatedSnapshot(260),
      overflowBilling: {
        ok: false,
        errorCode: "http-503",
        errorMessage: "Ubicloud current invoice request failed with HTTP 503.",
      },
    });

    assert.equal(decision.nextTierId, TIER_0_ID);
    assert.equal(decision.changed, false);
    assert.equal(decision.failClosed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.FAIL_CLOSED_OVERFLOW_METER_ERROR);
    const meterAlert = decision.alerts.find(
      (alert) => alert.code === ALERT_CODES.OVERFLOW_METER_UNAVAILABLE,
    );
    assert.ok(meterAlert);
    assert.equal(meterAlert.severity, ALERT_SEVERITIES.CRITICAL);
    assert.equal(
      decision.alerts.some((alert) => alert.code === ALERT_CODES.NON_SECRET_ROLES_PAUSED),
      false,
    );
  });

  test("Tier 0 (>= 85%) with unconfigured overflow meter enters Tier 1 with WARNING alert", () => {
    const decision = evaluate(TIER_0_ID, {
      billing: simulatedSnapshot(260),
      overflowBilling: overflowUnconfigured(),
    });

    assert.equal(decision.nextTierId, TIER_1_ID);
    assert.equal(decision.changed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.BUDGET_THRESHOLD_TRIPPED);
    const unconfiguredAlert = decision.alerts.find(
      (alert) => alert.code === ALERT_CODES.OVERFLOW_METER_UNCONFIGURED,
    );
    assert.ok(unconfiguredAlert);
    assert.equal(unconfiguredAlert.severity, ALERT_SEVERITIES.WARNING);
    assert.match(unconfiguredAlert.message, /assumed active and not verified via API/u);
  });

  test("stays steady on Tier 1 with WARNING alert when Layer 2 overflow token is unconfigured", () => {
    const decision = evaluate(TIER_1_ID, {
      billing: simulatedSnapshot(265),
      overflowBilling: overflowUnconfigured(),
    });

    assert.equal(decision.nextTierId, TIER_1_ID);
    assert.equal(decision.changed, false);
    assert.equal(decision.failClosed, false);
    assert.equal(decision.reason, TRANSITION_REASONS.STEADY);
    assert.equal(decision.alerts.length, 1);
    assert.equal(decision.alerts[0]?.severity, ALERT_SEVERITIES.WARNING);
    assert.equal(decision.alerts[0]?.code, ALERT_CODES.OVERFLOW_METER_UNCONFIGURED);
    assert.match(decision.alerts[0]?.message ?? "", /assumed active and not verified via API/u);
  });

  test("fails closed holding Tier 1 with WARNING alert on overflow meter API error (never reverts to GHEC)", () => {
    const decision = evaluate(TIER_1_ID, {
      currentTierSince: new Date("2026-06-12T09:00:00Z"),
      billing: simulatedSnapshot(210),
      overflowBilling: {
        ok: false,
        errorCode: "http-502",
        errorMessage: "Bad Gateway",
      },
    });

    assert.equal(decision.nextTierId, TIER_1_ID);
    assert.equal(decision.changed, false);
    assert.equal(decision.failClosed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.FAIL_CLOSED_OVERFLOW_METER_ERROR);
    assert.deepEqual(decision.patches, []);
    assert.equal(decision.alerts[0]?.severity, ALERT_SEVERITIES.WARNING);
    assert.equal(decision.alerts[0]?.code, ALERT_CODES.OVERFLOW_METER_UNAVAILABLE);
  });

  test("emits critical lag-aware hard alert at >= 92% primary spend ($276 / $300)", () => {
    const decision = evaluate(TIER_0_ID, {
      billing: simulatedSnapshot(276),
      overflowBilling: overflowConfigured(10),
    });

    assert.equal(decision.nextTierId, TIER_1_ID);
    const hardAlert = decision.alerts.find(
      (alert) => alert.code === ALERT_CODES.PRIMARY_BUDGET_HARD_ALERT,
    );
    assert.ok(hardAlert);
    assert.equal(hardAlert.severity, ALERT_SEVERITIES.CRITICAL);
  });

  test("resets cleanly to Tier 0 on new UTC month from both Tier 1 overflow and Pause", () => {
    const cases = [
      {
        from: TIER_1_ID,
        since: "2026-06-28T09:00:00Z",
        now: "2026-07-01T00:05:00Z",
      },
      {
        from: TIER_1_ID,
        since: "2026-12-29T09:00:00Z",
        now: "2027-01-03T06:00:00Z",
      },
      {
        from: PAUSE_ID,
        since: "2026-06-28T09:00:00Z",
        now: "2026-07-02T06:00:00Z",
      },
      {
        from: PAUSE_ID,
        since: "2026-06-30T23:59:59Z",
        now: "2026-07-19T06:00:00Z",
      },
    ];
    for (const { from, since, now } of cases) {
      const utcNow = new Date(now);
      const decision = evaluate(from, {
        currentTierSince: new Date(since),
        utcNow,
        billing: simulatedSnapshot(4.5, utcNow),
      });

      assert.equal(decision.nextTierId, TIER_0_ID, `${from} -> ${now}`);
      assert.equal(decision.changed, true);
      assert.equal(decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
      assert.equal(
        decision.alerts.some((a) => a.code === ALERT_CODES.MONTHLY_UTC_RESET_APPLIED),
        true,
      );
    }
  });

  test("holds pause and tier-1-overflow in a new UTC month when that month's spend is already over the trip", () => {
    for (const tierId of [PAUSE_ID, TIER_1_ID]) {
      const decision = evaluate(tierId, {
        currentTierSince: new Date("2026-05-28T09:00:00Z"),
        billing: simulatedSnapshot(260),
        overflowBilling: overflowConfigured(10),
      });

      assert.equal(decision.nextTierId, tierId);
      assert.equal(decision.changed, false);
      assert.notEqual(decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
    }
  });

  test("holds current tier mid-month when billing readout dips from lag (both Tier 1 and Pause)", () => {
    for (const tierId of [TIER_1_ID, PAUSE_ID]) {
      const held = evaluate(tierId, {
        currentTierSince: new Date("2026-06-12T09:00:00Z"),
        utcNow: MID_MONTH_UTC,
        billing: simulatedSnapshot(240, MID_MONTH_UTC),
        overflowBilling: overflowConfigured(10),
      });
      assert.equal(held.nextTierId, tierId);
      assert.equal(held.changed, false);
      assert.equal(held.reason, TRANSITION_REASONS.HELD_MID_MONTH_MONOTONIC);
    }
  });

  test("fails closed on primary billing API error, holding current tier with zero patches", () => {
    const decision = evaluate(PAUSE_ID, {
      billing: {
        ok: false,
        errorCode: "http-503",
        errorMessage: "Service Unavailable",
      },
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    assert.equal(decision.changed, false);
    assert.equal(decision.failClosed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.FAIL_CLOSED_BILLING_ERROR);
    assert.deepEqual(decision.patches, []);
    assert.equal(decision.alerts[0]?.code, ALERT_CODES.BILLING_API_UNAVAILABLE);
    assert.equal(decision.alerts[0]?.severity, ALERT_SEVERITIES.CRITICAL);
  });

  test("still trips Tier 1 overflow to pause at $40 during a GitHub primary billing API outage", () => {
    const decision = evaluate(TIER_1_ID, {
      billing: {
        ok: false,
        errorCode: "http-503",
        errorMessage: "Service Unavailable",
      },
      overflowBilling: overflowConfigured(40),
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    assert.equal(decision.changed, true);
    assert.equal(decision.failClosed, false);
    assert.equal(decision.reason, TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED);
    assert.equal(
      decision.alerts.some((alert) => alert.code === ALERT_CODES.OVERFLOW_CAP_TRIPPED),
      true,
    );
    assert.equal(
      decision.alerts.some((alert) => alert.code === ALERT_CODES.NON_SECRET_ROLES_PAUSED),
      true,
    );
  });

  test("supports manual override and rollback without touching HOSTED_* roles", () => {
    const rollback = evaluate(PAUSE_ID, {
      billing: simulatedSnapshot(280),
      manualOverride: {
        targetTierId: TIER_0_ID,
        reason: "operator emergency rollback",
      },
    });

    assert.equal(rollback.nextTierId, TIER_0_ID);
    assert.equal(rollback.changed, true);
    assert.equal(rollback.overrideApplied, true);
    assert.equal(rollback.reason, TRANSITION_REASONS.MANUAL_OVERRIDE);
    assert.equal(rollback.hostedRolesUntouched, true);
    assert.equal(
      rollback.patches.every((patch) => isSpilloverRoleVariable(patch.variable)),
      true,
    );

    const invalid = evaluate(PAUSE_ID, {
      billing: simulatedSnapshot(260),
      manualOverride: { targetTierId: "non-existent-tier" },
    });

    assert.equal(invalid.nextTierId, PAUSE_ID);
    assert.equal(invalid.failClosed, true);
    assert.equal(invalid.reason, TRANSITION_REASONS.FAIL_CLOSED_INVALID_OVERRIDE);
    assert.deepEqual(invalid.patches, []);
  });
});

describe("fresh-event requeue planner", () => {
  const baseCasualty: CasualtyRunCandidate = {
    repo: "melodic-software/private-app",
    workflowId: "pr-require-checks.yml",
    runId: 1001,
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    headBranch: "feat/demo",
    conclusion: "failure",
    supportsWorkflowDispatch: true,
    jobs: [
      {
        name: "Core Checks",
        conclusion: "failure",
        stepsCount: 0,
        annotations: [
          "The job was not started because recent account payments have failed or your spending limit needs to be increased.",
        ],
      },
    ],
  };

  test("plans fresh workflow_dispatch for spending-limit zero-step casualties and enforces max_requeues=1", () => {
    const duplicateSameBatch: CasualtyRunCandidate = {
      ...baseCasualty,
      runId: 1002,
    };
    const alreadyRequeuedPreviously: CasualtyRunCandidate = {
      ...baseCasualty,
      runId: 1003,
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };
    const priorKey = buildRequeueKey(
      alreadyRequeuedPreviously.repo,
      alreadyRequeuedPreviously.workflowId,
      alreadyRequeuedPreviously.headSha,
    );

    const plan = planFreshEventRequeues(
      [baseCasualty, duplicateSameBatch, alreadyRequeuedPreviously],
      {
        maxRequeuesPerRunKey: 1,
        priorRequeueCounts: { [priorKey]: 1 },
      },
    );

    assert.equal(plan.dispatches.length, 1);
    assert.equal(plan.dispatches[0]?.method, REQUEUE_METHOD);
    assert.equal(plan.dispatches[0]?.sourceRunId, 1001);
    assert.equal(plan.skipped.length, 2);
    assert.deepEqual(
      plan.skipped.map((entry) => entry.reason),
      [REQUEUE_SKIP_REASONS.MAX_REQUEUES_REACHED, REQUEUE_SKIP_REASONS.MAX_REQUEUES_REACHED],
    );
  });

  test("skips runs that succeeded, ran steps, lacked spending-limit annotation, or lack dispatch", () => {
    const plan = planFreshEventRequeues([
      { ...baseCasualty, runId: 2001, conclusion: "success" },
      {
        ...baseCasualty,
        runId: 2002,
        jobs: [
          {
            name: "Test",
            conclusion: "failure",
            stepsCount: 4,
            annotations: ["spending limit"],
          },
        ],
      },
      {
        ...baseCasualty,
        runId: 2003,
        jobs: [
          {
            name: "Test",
            conclusion: "failure",
            stepsCount: 0,
            annotations: ["runner offline"],
          },
        ],
      },
      { ...baseCasualty, runId: 2004, supportsWorkflowDispatch: false },
    ]);

    assert.equal(plan.dispatches.length, 0);
    assert.deepEqual(
      plan.skipped.map((entry) => entry.reason),
      [
        REQUEUE_SKIP_REASONS.NOT_FAILURE,
        REQUEUE_SKIP_REASONS.STEPS_EXECUTED,
        REQUEUE_SKIP_REASONS.NOT_SPENDING_LIMIT_CAUSE,
        REQUEUE_SKIP_REASONS.MISSING_DISPATCH_TARGET,
      ],
    );
    assert.equal(findSpendingLimitAnnotation(["runner offline"]), undefined);
  });
});

describe("CLI orchestration, fail-closed guards, and summary rendering", () => {
  test("dry-run defaults to true and never writes org variables even when threshold trips", async () => {
    const { deps, applied } = fakeDeps();

    const options = parseCliOptionsFromEnv({
      SIMULATED_SPEND: "265",
      ORGANIZATION_NAME: "melodic-software",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
    });
    assert.equal(options.dryRun, true);

    const result = await runFailoverCli(options, deps);
    assert.equal(result.exitCode, 0);
    assert.equal(result.dryRun, true);
    assert.equal(result.decision.nextTierId, TIER_1_ID);
    assert.equal(result.appliedPatchCount, 0);
    assert.equal(applied(), 0);
    assert.match(result.summaryMarkdown, /dry-run \(no writes\)/u);
    assert.match(result.outputsText, /next-tier=tier-1-overflow/u);
  });

  test("live mode fails closed with zero writes when reading org runner state fails", async () => {
    const { deps, applied } = fakeDeps({
      variableStore: {
        scope: "organization",
        targetLabel: "melodic-software",
        async readRunnerState() {
          throw new Error("GET /orgs/melodic-software/actions/variables failed with HTTP 500");
        },
        async applySpilloverPatches() {
          return 3;
        },
      },
    });

    for (const override of [{}, { TARGET_TIER: PAUSE_ID }]) {
      const result = await runFailoverCli(
        parseCliOptionsFromEnv({ ...LIVE_ENV, ...override }),
        deps,
      );
      assert.equal(result.exitCode, 1);
      assert.equal(result.decision.failClosed, true);
      assert.equal(result.decision.reason, TRANSITION_REASONS.FAIL_CLOSED_BILLING_ERROR);
      assert.deepEqual(result.decision.patches, []);
      assert.equal(result.appliedPatchCount, 0);
      assert.equal(applied(), 0);
      assert.match(result.decision.alerts[0]?.message ?? "", /org-state-unavailable/u);
    }
  });

  test("main writes GITHUB_OUTPUT and GITHUB_STEP_SUMMARY cleanly", async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "budget-failover-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const outputFile = path.join(tempDir, "github-output");
    const summaryFile = path.join(tempDir, "github-summary");
    fs.writeFileSync(outputFile, "", "utf8");
    fs.writeFileSync(summaryFile, "", "utf8");

    const exitCode = await main({
      DRY_RUN: "true",
      SIMULATED_SPEND: "255",
      SIMULATED_OVERFLOW_SPEND: "41",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(exitCode, 0);
    const outputText = fs.readFileSync(outputFile, "utf8");
    const summaryText = fs.readFileSync(summaryFile, "utf8");
    assert.match(outputText, /^next-tier=pause$/mu);
    assert.match(outputText, /^overflow-spend-usd=41$/mu);
    assert.match(summaryText, /CI Budget Failover Evaluation/u);
    assert.match(summaryText, /Overflow Spend.*\$41\.00/u);

    const formatted = renderFailoverStepSummary({
      decision: evaluate(TIER_0_ID, {
        currentRoleValues: {},
        billing: simulatedSnapshot(255),
        overflowBilling: overflowConfigured(12),
      }),
      requeuePlan: planFreshEventRequeues([]),
      dryRun: true,
      appliedPatchCount: 0,
      dispatchedRequeueCount: 0,
    });
    assert.match(formatted, /RUNNER_ROLE_HOSTED_LIGHT/u);
    assert.match(
      serializeGitHubOutputs({
        decision: evaluate(TIER_0_ID, {
          currentRoleValues: {},
          billing: simulatedSnapshot(100),
        }),
        requeuePlan: planFreshEventRequeues([]),
        dryRun: true,
        appliedPatchCount: 0,
        dispatchedRequeueCount: 0,
      }),
      /patch-count=3/u,
    );
  });
});
