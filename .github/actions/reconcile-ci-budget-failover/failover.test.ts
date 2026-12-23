import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import runnerRoles from "../../scripts/check-runner-roles.cjs";
import {
  aggregatePrivateActionsBilling,
  buildSimulatedBillingSummary,
  computeElapsedDaysInMonth,
  extrapolateMonthlySpend,
  UnresolvedRepositoryVisibilityError,
} from "./billing.ts";
import { main, parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import {
  createGitHubBudgetClient,
  type GitHubBudgetClient,
} from "./github-client.ts";
import {
  assertSpilloverOnlyPatches,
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
import {
  buildRequeueKey,
  findSpendingLimitAnnotation,
  planFreshEventRequeues,
} from "./requeue.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import {
  renderFailoverStepSummary,
  serializeGitHubOutputs,
} from "./summary.ts";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  type BillingSnapshot,
  type CasualtyRunCandidate,
  type FailoverPolicy,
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
const PAUSE_ID = "pause";

function tierRoleValues(tierId: string): Record<SpilloverRoleVariable, string> {
  const tier = findTierById(DEFAULT_POLICY, tierId);
  assert.ok(tier, `expected tier ${tierId}`);
  return { ...tier.roleTargets };
}

function simulatedSnapshot(
  spendUsd: number,
  utcNow = MID_MONTH_UTC,
): BillingSnapshot {
  return {
    ok: true,
    summary: buildSimulatedBillingSummary(spendUsd, DEFAULT_POLICY, utcNow),
  };
}

describe("policy loading and HOSTED_* immutability validation", () => {
  test("loads default runner-tiers.json and matches the expected ladder", () => {
    assert.equal(fs.existsSync(defaultPolicyPath()), true);
    const primary = getPrimaryTier(DEFAULT_POLICY);
    assert.equal(primary.id, TIER_0_ID);
    assert.equal(primary.monthlyBudgetUsd, 300);
    assert.equal(primary.tripPercent, 85);
    assert.equal(primary.hardAlertPercent, 92);
    assert.equal(primary.protectedReservePercent, 15);
    assert.deepEqual(
      DEFAULT_POLICY.tiers.map((tier) => tier.id),
      [TIER_0_ID, PAUSE_ID],
    );
  });

  test("Tier 0 uses the fallback that check-runner-roles enforces for each spillover role", () => {
    assert.deepEqual(
      getPrimaryTier(DEFAULT_POLICY).roleTargets,
      Object.fromEntries(
        SPILLOVER_ROLE_VARIABLES.map((variable) => [
          variable,
          runnerRoles.ROLES.get(variable.replace("RUNNER_ROLE_", ""))?.fallback,
        ]),
      ),
    );
  });

  test("rejects any policy attempting to target RUNNER_ROLE_HOSTED_* variables", () => {
    const raw = JSON.parse(fs.readFileSync(defaultPolicyPath(), "utf8")) as {
      tiers: Array<{ roleTargets: Record<string, string> }>;
    };
    const mutated = structuredClone(raw);
    const firstTier = mutated.tiers[0];
    assert.ok(firstTier);
    firstTier.roleTargets.RUNNER_ROLE_HOSTED_LIGHT = "external-runner";

    assert.throws(
      () => validateFailoverPolicy(mutated),
      ProtectedRoleViolationError,
    );
  });

  test("assertSpilloverOnlyPatches rejects RUNNER_ROLE_HOSTED_LIGHT and RUNNER_ROLE_HOSTED_BUILD", () => {
    for (const hostedRole of PROTECTED_HOSTED_ROLE_VARIABLES) {
      assert.equal(isProtectedHostedRoleVariable(hostedRole), true);
      assert.equal(isSpilloverRoleVariable(hostedRole), false);
      assert.throws(
        () =>
          assertSpilloverOnlyPatches([
            {
              variable: hostedRole,
              previousValue: "ubuntu-slim",
              nextValue: "other",
            },
          ]),
        ProtectedRoleViolationError,
      );
    }
    assert.throws(
      () =>
        assertSpilloverOnlyPatches([
          {
            variable: "RUNNER_ROLE_HOSTED_CUSTOM",
            previousValue: "",
            nextValue: "x",
          },
        ]),
      ProtectedRoleViolationError,
    );
  });

  test("rejects a reserve, alert, projection or requeue limit outside its bounds", () => {
    const raw = JSON.parse(fs.readFileSync(defaultPolicyPath(), "utf8"));
    const [primary, ...rest] = raw.tiers;
    const withPrimary = (change: Record<string, number>) => ({
      ...raw,
      tiers: [{ ...primary, ...change }, ...rest],
    });
    const cases: ReadonlyArray<readonly [unknown, RegExp]> = [
      [
        withPrimary({ protectedReservePercent: 20 }),
        /protectedReservePercent/u,
      ],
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
    assert.throws(
      () => validateFailoverPolicy({ schemaVersion: 99 }),
      PolicyValidationError,
    );
  });
});

describe("itemized enterprise billing aggregator", () => {
  test("tracks included allowance spend from grossAmount even when discountAmount == grossAmount and netAmount == 0", () => {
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

  test("fails closed with UnresolvedRepositoryVisibilityError when Actions row visibility cannot be resolved", () => {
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

    assert.throws(
      () =>
        aggregatePrivateActionsBilling(payload, {
          policy: DEFAULT_POLICY,
          utcNow: MID_MONTH_UTC,
          repositoryVisibilityByName: { "known-public": "public" },
        }),
      (error: unknown) =>
        error instanceof UnresolvedRepositoryVisibilityError &&
        error.repositories.includes("mystery-repo"),
    );
  });

  test("computeElapsedDaysInMonth and extrapolateMonthlySpend clamp day 1 safely", () => {
    assert.equal(computeElapsedDaysInMonth(MONTH_START_UTC), 1);
    assert.equal(extrapolateMonthlySpend(10, 1, 30), 300);
  });
});

describe("deterministic failover state machine", () => {
  test("stays steady on Tier 0 at 84% spend ($252 / $300)", () => {
    const decision = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: TIER_0_ID,
      currentRoleValues: tierRoleValues(TIER_0_ID),
      utcNow: MID_MONTH_UTC,
      billing: simulatedSnapshot(252),
    });

    assert.equal(decision.nextTierId, TIER_0_ID);
    assert.equal(decision.changed, false);
    assert.equal(decision.reason, TRANSITION_REASONS.STEADY);
    assert.deepEqual(decision.patches, []);
    assert.deepEqual(decision.alerts, []);
    assert.equal(decision.hostedRolesUntouched, true);
  });

  test("pauses the spillover roles at 85% spend ($255 / $300) and patches only spillover roles", () => {
    const decision = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: TIER_0_ID,
      currentRoleValues: tierRoleValues(TIER_0_ID),
      utcNow: MID_MONTH_UTC,
      billing: simulatedSnapshot(255),
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    assert.equal(decision.changed, true);
    assert.equal(decision.reason, TRANSITION_REASONS.BUDGET_THRESHOLD_TRIPPED);
    assert.deepEqual(
      decision.patches.map((patch) => patch.variable),
      [...SPILLOVER_ROLE_VARIABLES],
    );
    assert.equal(
      decision.alerts.some(
        (a) => a.code === ALERT_CODES.PRIMARY_BUDGET_TRIPPED,
      ),
      true,
    );
    assert.equal(
      decision.alerts.some(
        (a) => a.code === ALERT_CODES.NON_SECRET_ROLES_PAUSED,
      ),
      true,
    );
    assert.equal(decision.hostedRolesUntouched, true);
  });

  test("emits critical lag-aware hard alert at >= 92% primary spend ($276 / $300)", () => {
    const decision = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: TIER_0_ID,
      currentRoleValues: tierRoleValues(TIER_0_ID),
      utcNow: MID_MONTH_UTC,
      billing: simulatedSnapshot(276),
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    const hardAlert = decision.alerts.find(
      (alert) => alert.code === ALERT_CODES.PRIMARY_BUDGET_HARD_ALERT,
    );
    assert.ok(hardAlert);
    assert.equal(hardAlert.severity, ALERT_SEVERITIES.CRITICAL);
  });

  test("resets to Tier 0 on the first successful run of a new UTC month, whatever the day", () => {
    const cases = [
      { since: "2026-06-28T09:00:00Z", now: "2026-07-01T00:05:00Z" },
      { since: "2026-06-28T09:00:00Z", now: "2026-07-02T06:00:00Z" },
      { since: "2026-06-30T23:59:59Z", now: "2026-07-19T06:00:00Z" },
      { since: "2026-12-29T09:00:00Z", now: "2027-01-03T06:00:00Z" },
    ];
    for (const { since, now } of cases) {
      const utcNow = new Date(now);
      const decision = evaluateFailoverTransition({
        policy: DEFAULT_POLICY,
        currentTierId: PAUSE_ID,
        currentTierSince: new Date(since),
        currentRoleValues: tierRoleValues(PAUSE_ID),
        utcNow,
        billing: simulatedSnapshot(4.5, utcNow),
      });

      assert.equal(decision.nextTierId, TIER_0_ID, now);
      assert.equal(decision.changed, true);
      assert.equal(decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
      assert.equal(
        decision.alerts.some(
          (a) => a.code === ALERT_CODES.MONTHLY_UTC_RESET_APPLIED,
        ),
        true,
      );
    }
  });

  test("holds the pause in a new month when that month's spend is already over the trip", () => {
    const decision = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: PAUSE_ID,
      currentTierSince: new Date("2026-05-28T09:00:00Z"),
      currentRoleValues: tierRoleValues(PAUSE_ID),
      utcNow: MID_MONTH_UTC,
      billing: simulatedSnapshot(260),
    });

    assert.equal(decision.nextTierId, PAUSE_ID);
    assert.equal(decision.changed, false);
  });

  test("fails closed on billing API error, holding current tier with zero patches", () => {
    const decision = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: PAUSE_ID,
      currentRoleValues: tierRoleValues(PAUSE_ID),
      utcNow: MID_MONTH_UTC,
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

  test("supports manual override and rollback without touching HOSTED_* roles", () => {
    const rollback = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: PAUSE_ID,
      currentRoleValues: tierRoleValues(PAUSE_ID),
      utcNow: MID_MONTH_UTC,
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
      rollback.patches.every((patch) =>
        isSpilloverRoleVariable(patch.variable),
      ),
      true,
    );

    const invalid = evaluateFailoverTransition({
      policy: DEFAULT_POLICY,
      currentTierId: PAUSE_ID,
      currentRoleValues: tierRoleValues(PAUSE_ID),
      utcNow: MID_MONTH_UTC,
      billing: simulatedSnapshot(260),
      manualOverride: { targetTierId: "non-existent-tier" },
    });

    assert.equal(invalid.nextTierId, PAUSE_ID);
    assert.equal(invalid.failClosed, true);
    assert.equal(
      invalid.reason,
      TRANSITION_REASONS.FAIL_CLOSED_INVALID_OVERRIDE,
    );
    assert.deepEqual(invalid.patches, []);
  });

  test("holds the pause for the rest of its own month when the billing readout dips from lag", () => {
    for (const { since, now } of [
      { since: "2026-06-12T09:00:00Z", now: "2026-06-15T12:00:00Z" },
      { since: "2026-07-01T00:05:00Z", now: "2026-07-01T12:00:00Z" },
    ]) {
      const utcNow = new Date(now);
      const held = evaluateFailoverTransition({
        policy: DEFAULT_POLICY,
        currentTierId: PAUSE_ID,
        currentTierSince: new Date(since),
        currentRoleValues: tierRoleValues(PAUSE_ID),
        utcNow,
        billing: simulatedSnapshot(240, utcNow),
      });
      assert.equal(held.nextTierId, PAUSE_ID, now);
      assert.equal(held.changed, false);
      assert.equal(held.reason, TRANSITION_REASONS.HELD_MID_MONTH_MONOTONIC);
    }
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
      [
        REQUEUE_SKIP_REASONS.MAX_REQUEUES_REACHED,
        REQUEUE_SKIP_REASONS.MAX_REQUEUES_REACHED,
      ],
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

function buildMockGitHubResponse(method: string, url: string): Response {
  if (url.includes("/settings/billing/usage")) {
    return new Response(
      JSON.stringify({
        usageItems: [
          {
            product: "Actions",
            quantity: 5000,
            unitType: "Minutes",
            grossAmount: 260,
            discountAmount: 260,
            netAmount: 0,
            repositoryName: "private-repo",
          },
          {
            product: "Actions",
            quantity: 9000,
            unitType: "Minutes",
            grossAmount: 500,
            discountAmount: 500,
            netAmount: 0,
            repositoryName: "public-repo",
          },
        ],
      }),
      { status: 200 },
    );
  }
  if (method === "GET" && url.includes("/orgs/melodic-software/repos")) {
    if (url.includes("page=2")) {
      return new Response(
        JSON.stringify([
          {
            name: "private-repo",
            full_name: "melodic-software/private-repo",
            private: true,
            visibility: "private",
          },
        ]),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify([
        {
          name: "public-repo",
          full_name: "melodic-software/public-repo",
          private: false,
          visibility: "public",
        },
      ]),
      {
        status: 200,
        headers: {
          link: '<https://api.example.test/orgs/melodic-software/repos?per_page=100&type=all&page=2>; rel="next"',
        },
      },
    );
  }
  if (method === "GET" && url.includes("/actions/variables/")) {
    const name = url.split("/").at(-1) ?? "";
    const value = name === "CI_BUDGET_ACTIVE_TIER" ? TIER_0_ID : "ubuntu-24.04";
    return new Response(
      JSON.stringify({ value, updated_at: "2026-06-01T00:05:00Z" }),
      { status: 200 },
    );
  }
  return new Response(null, { status: 204 });
}

describe("CLI orchestration, summary rendering, and GitHub client", () => {
  test("dry-run defaults to true and never writes org variables even when threshold trips", async () => {
    let applyCalled = 0;
    const fakeClient: GitHubBudgetClient = {
      async fetchEnterpriseActionsUsage() {
        return { usageItems: [] };
      },
      async listOrgRepositoryVisibility() {
        return {};
      },
      async readOrgRunnerState() {
        return { roleValues: tierRoleValues(TIER_0_ID) };
      },
      async applySpilloverPatches() {
        applyCalled += 1;
        return 3;
      },
      async dispatchFreshWorkflow() {},
    };

    const options = parseCliOptionsFromEnv({
      SIMULATED_SPEND: "265",
      ORGANIZATION_NAME: "melodic-software",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
    });
    assert.equal(options.dryRun, true);

    const result = await runFailoverCli(options, fakeClient);
    assert.equal(result.exitCode, 0);
    assert.equal(result.dryRun, true);
    assert.equal(result.decision.nextTierId, PAUSE_ID);
    assert.equal(result.appliedPatchCount, 0);
    assert.equal(applyCalled, 0);
    assert.match(result.summaryMarkdown, /dry-run \(no writes\)/u);
    assert.match(result.outputsText, /next-tier=pause/u);
  });

  test("simulated spend without explicit target-tier forces dry-run even if DRY_RUN=false", async () => {
    let applyCalled = 0;
    const fakeClient: GitHubBudgetClient = {
      async fetchEnterpriseActionsUsage() {
        return { usageItems: [] };
      },
      async listOrgRepositoryVisibility() {
        return {};
      },
      async readOrgRunnerState() {
        return { roleValues: tierRoleValues(TIER_0_ID) };
      },
      async applySpilloverPatches() {
        applyCalled += 1;
        return 3;
      },
      async dispatchFreshWorkflow() {},
    };

    const options = parseCliOptionsFromEnv({
      DRY_RUN: "false",
      SIMULATED_SPEND: "270",
      ORGANIZATION_NAME: "melodic-software",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
    });
    const result = await runFailoverCli(options, fakeClient);
    assert.equal(result.dryRun, true);
    assert.equal(applyCalled, 0);
  });

  test("live mode applies only spillover patches and dispatches workflow_dispatch (never rerun)", async () => {
    const requests: Array<{ method: string; url: string; body?: string }> = [];
    const client = createGitHubBudgetClient({
      token: "test-token",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        requests.push({
          method,
          url,
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
        });
        return buildMockGitHubResponse(method, url);
      },
    });

    const options = parseCliOptionsFromEnv({
      DRY_RUN: "false",
      ENTERPRISE_SLUG: "melodic-ent",
      ORGANIZATION_NAME: "melodic-software",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
      REQUEUE_CANDIDATES_JSON: JSON.stringify([
        {
          repo: "melodic-software/private-repo",
          workflowId: "pr-require-checks.yml",
          runId: 9001,
          headSha: "cccccccccccccccccccccccccccccccccccccccc",
          headBranch: "feat/fix",
          conclusion: "failure",
          supportsWorkflowDispatch: true,
          jobs: [
            {
              name: "Core Checks",
              conclusion: "failure",
              stepsCount: 0,
              annotations: ["spending limit reached"],
            },
          ],
        },
      ]),
    });

    const result = await runFailoverCli(options, client);
    assert.equal(result.dryRun, false);
    assert.equal(result.decision.nextTierId, PAUSE_ID);
    assert.equal(result.appliedPatchCount, 3);
    assert.equal(result.dispatchedRequeueCount, 1);

    const patchUrls = requests
      .filter((req) => req.method === "PATCH")
      .map((req) => req.url);
    assert.equal(
      patchUrls.some((url) => url.includes("RUNNER_ROLE_HOSTED_")),
      false,
    );
    assert.equal(
      requests.some((req) => req.url.includes("/rerun")),
      false,
    );
    assert.equal(
      requests.some(
        (req) =>
          req.method === "POST" &&
          req.url.endsWith(
            "/actions/workflows/pr-require-checks.yml/dispatches",
          ),
      ),
      true,
    );
  });

  function clientWithActiveTierVariable(
    variable: Readonly<Record<string, string>>,
  ): GitHubBudgetClient {
    return createGitHubBudgetClient({
      token: "test-token",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.endsWith("/CI_BUDGET_ACTIVE_TIER")) {
          return new Response(JSON.stringify(variable), { status: 200 });
        }
        if (url.includes("/settings/billing/usage")) {
          return new Response(JSON.stringify({ usageItems: [] }), {
            status: 200,
          });
        }
        return buildMockGitHubResponse(method, url);
      },
    });
  }

  const LIVE_JANUARY_SECOND = {
    DRY_RUN: "false",
    ENTERPRISE_SLUG: "melodic-ent",
    ORGANIZATION_NAME: "melodic-software",
    UTC_NOW: "2027-01-02T06:00:00Z",
  };

  test("live mode takes the month of the active tier from the variable's updated_at", async () => {
    const result = await runFailoverCli(
      parseCliOptionsFromEnv(LIVE_JANUARY_SECOND),
      clientWithActiveTierVariable({
        value: PAUSE_ID,
        updated_at: "2026-12-28T09:00:00Z",
      }),
    );
    assert.equal(result.decision.nextTierId, TIER_0_ID);
    assert.equal(result.decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
    assert.equal(result.appliedPatchCount > 0, true);
  });

  test("live mode fails closed when the active tier variable has no readable updated_at", async () => {
    for (const variable of [
      { value: PAUSE_ID },
      { value: PAUSE_ID, updated_at: "not a date" },
    ]) {
      const result = await runFailoverCli(
        parseCliOptionsFromEnv(LIVE_JANUARY_SECOND),
        clientWithActiveTierVariable(variable),
      );
      assert.equal(result.decision.failClosed, true);
      assert.equal(result.appliedPatchCount, 0);
      assert.match(
        result.decision.alerts[0]?.message ?? "",
        /org-state-unavailable.*updated_at/u,
      );
    }
  });

  test("live mode fails closed with zero writes when repository visibility cannot be resolved", async () => {
    let applyCalled = 0;
    const client: GitHubBudgetClient = {
      async fetchEnterpriseActionsUsage() {
        return {
          usageItems: [
            {
              product: "Actions",
              quantity: 5000,
              unitType: "Minutes",
              grossAmount: 260,
              discountAmount: 260,
              netAmount: 0,
              repositoryName: "unlisted-private-repo",
            },
          ],
        };
      },
      async listOrgRepositoryVisibility() {
        return { "other-repo": "public" };
      },
      async readOrgRunnerState() {
        return {
          activeTierId: PAUSE_ID,
          activeTierSince: MID_MONTH_UTC,
          roleValues: tierRoleValues(PAUSE_ID),
        };
      },
      async applySpilloverPatches() {
        applyCalled += 1;
        return 3;
      },
      async dispatchFreshWorkflow() {},
    };

    const options = parseCliOptionsFromEnv({
      DRY_RUN: "false",
      ENTERPRISE_SLUG: "melodic-ent",
      ORGANIZATION_NAME: "melodic-software",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
    });
    const result = await runFailoverCli(options, client);
    assert.equal(result.decision.failClosed, true);
    assert.equal(result.decision.nextTierId, PAUSE_ID);
    assert.equal(result.appliedPatchCount, 0);
    assert.equal(applyCalled, 0);
    assert.match(
      result.decision.alerts[0]?.message ?? "",
      /unknown-repository-visibility/u,
    );
  });

  test("live mode fails closed with zero writes when reading org runner state fails", async () => {
    let applyCalled = 0;
    const client: GitHubBudgetClient = {
      async fetchEnterpriseActionsUsage() {
        return { usageItems: [] };
      },
      async listOrgRepositoryVisibility() {
        return {};
      },
      async readOrgRunnerState() {
        throw new Error(
          "GET /orgs/melodic-software/actions/variables failed with HTTP 500",
        );
      },
      async applySpilloverPatches() {
        applyCalled += 1;
        return 3;
      },
      async dispatchFreshWorkflow() {},
    };

    const options = parseCliOptionsFromEnv({
      DRY_RUN: "false",
      ENTERPRISE_SLUG: "melodic-ent",
      ORGANIZATION_NAME: "melodic-software",
      UTC_NOW: MID_MONTH_UTC.toISOString(),
    });
    const result = await runFailoverCli(options, client);
    assert.equal(result.decision.failClosed, true);
    assert.equal(
      result.decision.reason,
      TRANSITION_REASONS.FAIL_CLOSED_BILLING_ERROR,
    );
    assert.deepEqual(result.decision.patches, []);
    assert.equal(result.appliedPatchCount, 0);
    assert.equal(applyCalled, 0);
    assert.match(
      result.decision.alerts[0]?.message ?? "",
      /org-state-unavailable/u,
    );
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
      UTC_NOW: MID_MONTH_UTC.toISOString(),
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    assert.equal(exitCode, 0);
    const outputText = fs.readFileSync(outputFile, "utf8");
    const summaryText = fs.readFileSync(summaryFile, "utf8");
    assert.match(outputText, /^next-tier=pause$/mu);
    assert.match(summaryText, /CI Budget Failover Evaluation/u);

    const formatted = renderFailoverStepSummary({
      decision: evaluateFailoverTransition({
        policy: DEFAULT_POLICY,
        currentTierId: TIER_0_ID,
        currentRoleValues: {},
        utcNow: MID_MONTH_UTC,
        billing: simulatedSnapshot(255),
      }),
      requeuePlan: planFreshEventRequeues([]),
      dryRun: true,
      appliedPatchCount: 0,
      dispatchedRequeueCount: 0,
    });
    assert.match(formatted, /RUNNER_ROLE_HOSTED_LIGHT/u);
    assert.match(
      serializeGitHubOutputs({
        decision: evaluateFailoverTransition({
          policy: DEFAULT_POLICY,
          currentTierId: TIER_0_ID,
          currentRoleValues: {},
          utcNow: MID_MONTH_UTC,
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
