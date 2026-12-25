import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { runFailoverCli } from "./cli.ts";
import {
  findOverflowTier,
  getPrimaryTier,
  loadFailoverPolicy,
  PolicyValidationError,
  validateFailoverPolicy,
} from "./policy.ts";
import { evaluateRepositoryOverride } from "./repository-routing.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import {
  type FailoverPolicy,
  type OverflowBillingSnapshot,
  REPOSITORY_ROUTING_STRATEGIES,
  type RepositoryRoutingOverride,
  type RoleVariablePatch,
  type SpilloverRoleVariable,
} from "./types.ts";
import type { RunnerVariableState, VariableStore } from "./variable-store.ts";

const DEFAULT_POLICY = loadFailoverPolicy();

function requireFirstOverride(policy: FailoverPolicy): RepositoryRoutingOverride {
  const first = policy.repositoryOverrides[0];
  assert.ok(first !== undefined, "expected at least one repository override");
  return first;
}

function requireOverflowTierTargets(policy: FailoverPolicy) {
  const overflow = findOverflowTier(policy);
  assert.ok(overflow !== undefined, "expected a capped-overflow tier");
  return overflow.roleTargets;
}

function makePolicyWithOverrides(overrides: readonly Record<string, unknown>[]): FailoverPolicy {
  return validateFailoverPolicy({
    ...DEFAULT_POLICY,
    repositoryOverrides: overrides,
  });
}

function makeHealthyOrgDecision(policy: FailoverPolicy) {
  return evaluateFailoverTransition({
    policy,
    currentTierId: "tier-0-ghec",
    currentRoleValues: getPrimaryTier(policy).roleTargets,
    utcNow: new Date("2026-12-25T00:00:00Z"),
    billing: {
      ok: true,
      summary: {
        privateSpendUsd: 90,
        privateNetOverageUsd: 0,
        privateMinutes: 20_000,
        privateRowCount: 10,
        publicExcludedRowCount: 0,
        nonActionsExcludedRowCount: 0,
        utilizationPercent: 30,
        remainingBudgetUsd: 210,
        projected30DaySpendUsd: 112.5,
        elapsedDaysInMonth: 24,
        spendByRepository: {},
        isSimulated: true,
      },
    },
  });
}

function makeInMemoryStore(
  scope: "organization" | "repository",
  targetLabel: string,
  initial: RunnerVariableState,
): VariableStore & { readonly applied: RoleVariablePatch[] } {
  const applied: RoleVariablePatch[] = [];
  return {
    scope,
    targetLabel,
    applied,
    async readRunnerState(): Promise<RunnerVariableState> {
      return initial;
    },
    async applySpilloverPatches(patches: readonly RoleVariablePatch[]): Promise<number> {
      applied.push(...patches);
      return patches.length;
    },
  };
}

describe("repositoryOverrides policy validation", () => {
  test("accepts valid prefer-overflow and pin-tier overrides and defaults omitted list to empty", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: "melodic-software/game-studio",
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Route factory workload to overflow first",
      },
      {
        repository: "melodic-software/github-iac",
        strategy: REPOSITORY_ROUTING_STRATEGIES.PIN_TIER,
        tierId: "tier-0-ghec",
        reason: "Keep priority repo on primary GHEC allowance while healthy",
      },
    ]);

    assert.equal(policy.repositoryOverrides.length, 2);
    assert.equal(DEFAULT_POLICY.repositoryOverrides.length, 0);
  });

  test("rejects malformed slugs, duplicate repos, unknown tiers, and invalid strategy combinations", () => {
    const invalidLists: ReadonlyArray<readonly [unknown, RegExp]> = [
      ["not-an-array", /repositoryOverrides must be an array/u],
      [
        [{ repository: "no-slash", strategy: "prefer-overflow", reason: "bad slug" }],
        /must be 'owner\/repo'/u,
      ],
      [
        [
          { repository: "melodic-software/a", strategy: "prefer-overflow", reason: "first" },
          { repository: "Melodic-Software/A", strategy: "prefer-overflow", reason: "dup" },
        ],
        /duplicate repository override/u,
      ],
      [
        [{ repository: "melodic-software/a", strategy: "round-robin", reason: "unsupported" }],
        /strategy 'round-robin'/u,
      ],
      [
        [{ repository: "melodic-software/a", strategy: "pin-tier", reason: "missing tierId" }],
        /tierId is required/u,
      ],
      [
        [
          {
            repository: "melodic-software/a",
            strategy: "pin-tier",
            tierId: "tier-99-ghost",
            reason: "bad tier",
          },
        ],
        /does not match any tier/u,
      ],
      [
        [
          {
            repository: "melodic-software/a",
            strategy: "prefer-overflow",
            tierId: "tier-0-ghec",
            reason: "not overflow",
          },
        ],
        /must reference a 'capped-overflow' tier/u,
      ],
    ];

    for (const [candidate, pattern] of invalidLists) {
      assert.throws(
        () => validateFailoverPolicy({ ...DEFAULT_POLICY, repositoryOverrides: candidate }),
        (error: unknown) => error instanceof PolicyValidationError && pattern.test(error.message),
      );
    }
  });
});

describe("evaluateRepositoryOverride", () => {
  test("routes prefer-overflow repository to overflow tier while org stays on primary tier", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: "melodic-software/game-studio",
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Protect GHEC allowance for priority repos",
      },
    ]);
    const orgDecision = makeHealthyOrgDecision(policy);
    const healthyOverflow: OverflowBillingSnapshot = {
      ok: true,
      configured: true,
      spendUsd: 12.5,
      source: "ubicloud",
    };

    const sut = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      overflowBilling: healthyOverflow,
      currentRoleValues: {},
    });

    assert.equal(sut.nextTierId, "tier-1-overflow");
    assert.equal(sut.changed, true);
    assert.equal(sut.failClosed, false);
    assert.deepEqual(
      sut.patches.map((patch) => [patch.variable, patch.nextValue]),
      [
        ["RUNNER_ROLE_LIGHT", "ubicloud-standard-2"],
        ["RUNNER_ROLE_BUILD", "ubicloud-standard-2"],
        ["RUNNER_ROLE_AGENT", "ubicloud-standard-2"],
      ],
    );
  });

  test("pauses prefer-overflow repository when overflow cap trips or overflow meter errors", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: "melodic-software/game-studio",
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Factory spillover",
      },
    ]);
    const orgDecision = makeHealthyOrgDecision(policy);

    const tripped = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 40, source: "ubicloud" },
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(tripped.nextTierId, "pause");
    assert.equal(tripped.changed, true);

    const meterError = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      overflowBilling: { ok: false, errorCode: "http-503", errorMessage: "down" },
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(meterError.nextTierId, "pause");
    assert.match(meterError.errorMessage ?? "", /http-503/u);
  });

  test("defers primary-budget pin to org failover target when org trips primary budget", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: "melodic-software/github-iac",
        strategy: REPOSITORY_ROUTING_STRATEGIES.PIN_TIER,
        tierId: "tier-0-ghec",
        reason: "Priority repo stays on GHEC until org trips",
      },
    ]);
    const trippedOrgDecision = evaluateFailoverTransition({
      policy,
      currentTierId: "tier-0-ghec",
      currentRoleValues: getPrimaryTier(policy).roleTargets,
      utcNow: new Date("2026-12-25T00:00:00Z"),
      billing: {
        ok: true,
        summary: {
          privateSpendUsd: 260,
          privateNetOverageUsd: 0,
          privateMinutes: 65_000,
          privateRowCount: 10,
          publicExcludedRowCount: 0,
          nonActionsExcludedRowCount: 0,
          utilizationPercent: 86.67,
          remainingBudgetUsd: 40,
          projected30DaySpendUsd: 325,
          elapsedDaysInMonth: 24,
          spendByRepository: {},
          isSimulated: true,
        },
      },
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
    });

    const sut = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision: trippedOrgDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
      currentTierId: "tier-0-ghec",
      currentRoleValues: getPrimaryTier(policy).roleTargets,
    });

    assert.equal(sut.nextTierId, "tier-1-overflow");
    assert.equal(sut.changed, true);
  });
});

describe("runFailoverCli repository override reconciliation", () => {
  test("reads overflow meter and applies repo-level spillover patches for prefer-overflow repos in live mode", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-repo-routing-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: "melodic-software/game-studio",
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Factory repo overflows early",
          },
        ],
      }),
    );

    const orgStore = makeInMemoryStore("organization", "melodic-software", {
      activeTierId: "tier-0-ghec",
      roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
    });
    const repoStores = new Map<string, ReturnType<typeof makeInMemoryStore>>();

    try {
      const sut = await runFailoverCli(
        {
          dryRun: false,
          policyPath,
          organization: "melodic-software",
          cleanupCanary: false,
          currentRoleValues: {},
          requeueCandidates: [],
          priorRequeueCounts: {},
          utcNow: new Date("2026-12-25T00:00:00Z"),
        },
        {
          variableStore: orgStore,
          createRepoVariableStore(owner, repo) {
            const store = makeInMemoryStore("repository", `${owner}/${repo}`, {
              roleValues: {} as Partial<Record<SpilloverRoleVariable, string>>,
            });
            repoStores.set(`${owner}/${repo}`, store);
            return store;
          },
          primaryMeter: {
            async readPrimaryBilling() {
              return {
                ok: true,
                summary: {
                  privateSpendUsd: 90,
                  privateNetOverageUsd: 0,
                  privateMinutes: 20_000,
                  privateRowCount: 5,
                  publicExcludedRowCount: 0,
                  nonActionsExcludedRowCount: 0,
                  utilizationPercent: 30,
                  remainingBudgetUsd: 210,
                  projected30DaySpendUsd: 112.5,
                  elapsedDaysInMonth: 24,
                  spendByRepository: {},
                  isSimulated: false,
                },
              };
            },
          },
          overflowMeter: {
            adapterId: "ubicloud-invoice",
            async readOverflowBilling() {
              return { ok: true, configured: true, spendUsd: 8.25, source: "ubicloud" };
            },
          },
        },
      );

      assert.equal(sut.decision.nextTierId, "tier-0-ghec");
      assert.equal(orgStore.applied.length, 0);
      assert.equal(sut.repositoryOverrideDecisions?.length, 1);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.nextTierId, "tier-1-overflow");
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.appliedPatchCount, 3);
      assert.equal(repoStores.get("melodic-software/game-studio")?.applied.length, 3);
      assert.match(sut.summaryMarkdown, /Repository Routing Overrides/u);
      assert.match(sut.summaryMarkdown, /melodic-software\/game-studio/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("queries overflow meter and keeps prefer-overflow repo paused when primary billing fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-repo-outage-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: "melodic-software/game-studio",
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Factory spillover",
          },
        ],
      }),
    );

    const orgStore = makeInMemoryStore("organization", "melodic-software", {
      activeTierId: "tier-0-ghec",
      roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
    });
    const repoStore = makeInMemoryStore("repository", "melodic-software/game-studio", {
      activeTierId: "pause",
      roleValues: {
        RUNNER_ROLE_LIGHT: "ci-budget-paused",
        RUNNER_ROLE_BUILD: "ci-budget-paused",
        RUNNER_ROLE_AGENT: "ci-budget-paused",
      },
    });
    let overflowMeterCalls = 0;

    try {
      const sut = await runFailoverCli(
        {
          dryRun: false,
          policyPath,
          organization: "melodic-software",
          cleanupCanary: false,
          currentRoleValues: {},
          requeueCandidates: [],
          priorRequeueCounts: {},
          utcNow: new Date("2026-12-25T00:00:00Z"),
        },
        {
          variableStore: orgStore,
          createRepoVariableStore: () => repoStore,
          primaryMeter: {
            async readPrimaryBilling() {
              return { ok: false, errorCode: "http-503", errorMessage: "GitHub billing outage" };
            },
          },
          overflowMeter: {
            adapterId: "ubicloud-invoice",
            async readOverflowBilling() {
              overflowMeterCalls += 1;
              return { ok: true, configured: true, spendUsd: 50, source: "ubicloud" };
            },
          },
        },
      );

      assert.equal(overflowMeterCalls, 1);
      assert.equal(sut.decision.failClosed, true);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.nextTierId, "pause");
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.changed, false);
      assert.equal(repoStore.applied.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
