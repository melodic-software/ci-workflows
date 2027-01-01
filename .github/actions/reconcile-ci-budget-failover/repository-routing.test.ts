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
const FICTIONAL_FACTORY_REPO = "melodic-software/example-factory-repo";
const FICTIONAL_PRIORITY_REPO = "melodic-software/example-priority-repo";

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
  return validateFailoverPolicy({ ...DEFAULT_POLICY, repositoryOverrides: overrides });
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
        datedSpend: [],
        unresolvedRepositories: [],
        isSimulated: true,
      },
    },
  });
}

function makeInMemoryStore(
  scope: "organization" | "repository",
  targetLabel: string,
  initial: RunnerVariableState,
): VariableStore & { readonly applied: RoleVariablePatch[]; readonly cleaned: string[] } {
  const applied: RoleVariablePatch[] = [];
  const cleaned: string[] = [];
  return {
    scope,
    targetLabel,
    applied,
    cleaned,
    async readRunnerState(): Promise<RunnerVariableState> {
      return initial;
    },
    async applySpilloverPatches(patches: readonly RoleVariablePatch[]): Promise<number> {
      applied.push(...patches);
      return patches.length;
    },
    async cleanupCanaryVariables(): Promise<readonly string[]> {
      const removed = [
        "CI_BUDGET_ACTIVE_TIER",
        "RUNNER_ROLE_LIGHT",
        "RUNNER_ROLE_BUILD",
        "RUNNER_ROLE_AGENT",
      ];
      cleaned.push(...removed);
      return removed;
    },
  };
}

describe("repositoryOverrides policy validation", () => {
  test("accepts prefer-overflow, pin-tier, and inherit-org overrides and defaults omitted list to empty", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_FACTORY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Route high-volume repo to overflow first",
      },
      {
        repository: FICTIONAL_PRIORITY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PIN_TIER,
        tierId: "tier-0-ghec",
        reason: "Keep priority repo on primary allowance while healthy",
      },
      {
        repository: "melodic-software/example-released-repo",
        strategy: REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG,
        reason: "Clear managed repository overrides and inherit org routing",
      },
    ]);

    assert.equal(policy.repositoryOverrides.length, 3);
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
            strategy: "inherit-org",
            tierId: "tier-0-ghec",
            reason: "disallowed tierId",
          },
        ],
        /tierId is not allowed/u,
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
        repository: FICTIONAL_FACTORY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Protect primary allowance for priority repos",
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

  test("pauses prefer-overflow repository when overflow cap trips, and holds it when the spend is unknown", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_FACTORY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Overflow spillover",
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
    assert.equal(meterError.nextTierId, "tier-1-overflow");
    assert.equal(meterError.failClosed, true);
    assert.match(meterError.errorMessage ?? "", /http-503/u);

    const missingSnapshot = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      overflowBilling: undefined,
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(missingSnapshot.nextTierId, "tier-1-overflow");
    assert.equal(missingSnapshot.failClosed, true);
    assert.match(missingSnapshot.errorMessage ?? "", /missing/u);

    const unconfiguredMeter = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      overflowBilling: { ok: true, configured: false, spendUsd: null, source: "ubicloud" },
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(unconfiguredMeter.nextTierId, "tier-1-overflow");
    assert.equal(unconfiguredMeter.failClosed, true);
    assert.match(unconfiguredMeter.errorMessage ?? "", /unconfigured/u);
  });

  test("keeps prefer-overflow repo paused across subsequent steady org-pause runs and blocks inherit-org on invalid override", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_FACTORY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Overflow spillover",
      },
      {
        repository: FICTIONAL_PRIORITY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG,
        reason: "Release back to org",
      },
    ]);
    const manualPauseDecision = evaluateFailoverTransition({
      policy,
      currentTierId: "tier-0-ghec",
      currentRoleValues: getPrimaryTier(policy).roleTargets,
      utcNow: new Date("2026-12-25T00:00:00Z"),
      billing: { ok: false, errorCode: "skipped", errorMessage: "manual" },
      manualOverride: { targetTierId: "pause", reason: "Emergency stop" },
    });

    const firstRunPaused = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision: manualPauseDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(firstRunPaused.nextTierId, "pause");
    assert.equal(firstRunPaused.changed, true);

    const steadyPausedOrgDecision = evaluateFailoverTransition({
      policy,
      currentTierId: "pause",
      currentTierSince: new Date("2026-12-25T00:00:00Z"),
      currentRoleValues: {
        RUNNER_ROLE_LIGHT: "ubuntu-slim",
        RUNNER_ROLE_BUILD: "ubuntu-24.04-arm",
        RUNNER_ROLE_AGENT: "ubuntu-24.04-arm",
      },
      utcNow: new Date("2026-12-25T00:15:00Z"),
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
          datedSpend: [],
          unresolvedRepositories: [],
          isSimulated: true,
        },
      },
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
    });
    assert.equal(steadyPausedOrgDecision.overrideApplied, false);
    assert.equal(steadyPausedOrgDecision.nextTierId, "pause");

    const secondRunStaysPaused = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision: steadyPausedOrgDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
      currentTierId: "pause",
      currentRoleValues: {
        RUNNER_ROLE_LIGHT: "ubuntu-slim",
        RUNNER_ROLE_BUILD: "ubuntu-24.04-arm",
        RUNNER_ROLE_AGENT: "ubuntu-24.04-arm",
      },
    });
    assert.equal(secondRunStaysPaused.nextTierId, "pause");
    assert.equal(secondRunStaysPaused.changed, false);

    const invalidOverrideDecision = evaluateFailoverTransition({
      policy,
      currentTierId: "tier-0-ghec",
      currentRoleValues: getPrimaryTier(policy).roleTargets,
      utcNow: new Date("2026-12-25T00:00:00Z"),
      billing: { ok: false, errorCode: "skipped", errorMessage: "manual" },
      manualOverride: { targetTierId: "tier-99-ghost", reason: "typo" },
    });

    const invalidPreferOverflow = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision: invalidOverrideDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(invalidPreferOverflow.failClosed, true);
    assert.equal(invalidPreferOverflow.changed, false);
    assert.equal(invalidPreferOverflow.patches.length, 0);

    const releaseOverride = policy.repositoryOverrides[1];
    assert.ok(releaseOverride !== undefined);
    const invalidInheritOrg = evaluateRepositoryOverride({
      policy,
      override: releaseOverride,
      orgDecision: invalidOverrideDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
      currentTierId: "tier-1-overflow",
      currentRoleValues: requireOverflowTierTargets(policy),
    });
    assert.equal(invalidInheritOrg.failClosed, true);
    assert.equal(invalidInheritOrg.changed, false);
  });

  test("inherit-org leaves manual RUNNER_ROLE_* pins untouched when CI_BUDGET_ACTIVE_TIER is absent", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_PRIORITY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG,
        reason: "Release managed variables only",
      },
    ]);
    const orgDecision = makeHealthyOrgDecision(policy);

    const sut = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      currentTierId: undefined,
      currentRoleValues: { RUNNER_ROLE_BUILD: "ubuntu-24.04" },
    });

    assert.equal(sut.changed, false);
    assert.equal(sut.failClosed, false);
  });

  test("marks pin-tier changed when role values match but CI_BUDGET_ACTIVE_TIER marker is missing", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_PRIORITY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PIN_TIER,
        tierId: "tier-0-ghec",
        reason: "Ensure active tier marker is persisted",
      },
    ]);
    const orgDecision = makeHealthyOrgDecision(policy);

    const sut = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      currentTierId: undefined,
      currentRoleValues: getPrimaryTier(policy).roleTargets,
    });

    assert.equal(sut.nextTierId, "tier-0-ghec");
    assert.equal(sut.changed, true);
    assert.equal(sut.patches.length, 0);
  });

  test("normalizes unrecognized or multiline CI_BUDGET_ACTIVE_TIER to unknown and marks changed", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_FACTORY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
        reason: "Overflow spillover",
      },
    ]);
    const orgDecision = makeHealthyOrgDecision(policy);

    const sut = evaluateRepositoryOverride({
      policy,
      override: requireFirstOverride(policy),
      orgDecision,
      overflowBilling: { ok: true, configured: true, spendUsd: 5, source: "ubicloud" },
      currentTierId: "spoofed\n::error::injected",
      currentRoleValues: requireOverflowTierTargets(policy),
    });

    assert.equal(sut.previousTierId, "unknown");
    assert.equal(sut.nextTierId, "tier-1-overflow");
    assert.equal(sut.changed, true);
  });

  test("defers primary-budget pin to org failover target when org trips primary budget", () => {
    const policy = makePolicyWithOverrides([
      {
        repository: FICTIONAL_PRIORITY_REPO,
        strategy: REPOSITORY_ROUTING_STRATEGIES.PIN_TIER,
        tierId: "tier-0-ghec",
        reason: "Priority repo stays on primary until org trips",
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
          datedSpend: [],
          unresolvedRepositories: [],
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
  test("reads overflow meter, applies patches, and cleans up inherit-org repos in live mode", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-repo-routing-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: FICTIONAL_FACTORY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Overflow repo spills early",
          },
          {
            repository: FICTIONAL_PRIORITY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG,
            reason: "Release repo back to org routing",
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
            const fullName = `${owner}/${repo}`;
            const initial: RunnerVariableState =
              fullName === FICTIONAL_PRIORITY_REPO
                ? {
                    activeTierId: "tier-1-overflow",
                    roleValues: requireOverflowTierTargets(DEFAULT_POLICY),
                  }
                : { roleValues: {} as Partial<Record<SpilloverRoleVariable, string>> };
            const store = makeInMemoryStore("repository", fullName, initial);
            repoStores.set(fullName, store);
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
                  datedSpend: [],
                  unresolvedRepositories: [],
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
      assert.equal(sut.repositoryOverrideDecisions?.length, 2);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.nextTierId, "tier-1-overflow");
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.appliedPatchCount, 3);
      assert.equal(repoStores.get(FICTIONAL_FACTORY_REPO)?.applied.length, 3);
      assert.equal(repoStores.get(FICTIONAL_PRIORITY_REPO)?.cleaned.length, 4);
      assert.match(sut.summaryMarkdown, /Repository Routing Overrides/u);
      assert.match(sut.summaryMarkdown, /cleaned 4 variable\(s\)/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("queries overflow meter, renders cap-trip reason, and keeps prefer-overflow repo paused when primary billing fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-repo-outage-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: FICTIONAL_FACTORY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Overflow spillover",
          },
        ],
      }),
    );

    const orgStore = makeInMemoryStore("organization", "melodic-software", {
      activeTierId: "tier-0-ghec",
      roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
    });
    const repoStore = makeInMemoryStore("repository", FICTIONAL_FACTORY_REPO, {
      activeTierId: "pause",
      workflowsDisabled: "true",
      roleValues: {
        RUNNER_ROLE_LIGHT: "ubuntu-slim",
        RUNNER_ROLE_BUILD: "ubuntu-24.04-arm",
        RUNNER_ROLE_AGENT: "ubuntu-24.04-arm",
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
      assert.match(sut.summaryMarkdown, /reached \$50/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("isolates per-repository write errors, still pauses later overrides, and returns exitCode 1", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-repo-isolation-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: FICTIONAL_PRIORITY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "First repo write fails",
          },
          {
            repository: FICTIONAL_FACTORY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Second repo must still pause on cap trip",
          },
        ],
      }),
    );

    const orgStore = makeInMemoryStore("organization", "melodic-software", {
      activeTierId: "tier-0-ghec",
      roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
    });
    const secondRepoStore = makeInMemoryStore("repository", FICTIONAL_FACTORY_REPO, {
      activeTierId: "tier-1-overflow",
      roleValues: requireOverflowTierTargets(DEFAULT_POLICY),
    });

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
            if (`${owner}/${repo}` === FICTIONAL_PRIORITY_REPO) {
              return {
                scope: "repository",
                targetLabel: FICTIONAL_PRIORITY_REPO,
                async readRunnerState() {
                  return {
                    activeTierId: "tier-1-overflow",
                    roleValues: requireOverflowTierTargets(DEFAULT_POLICY),
                  };
                },
                async applySpilloverPatches() {
                  throw new Error("HTTP 503 writing repo variable");
                },
              };
            }
            return secondRepoStore;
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
                  datedSpend: [],
                  unresolvedRepositories: [],
                  isSimulated: false,
                },
              };
            },
          },
          overflowMeter: {
            adapterId: "ubicloud-invoice",
            async readOverflowBilling() {
              return { ok: true, configured: true, spendUsd: 42, source: "ubicloud" };
            },
          },
        },
      );

      assert.equal(sut.exitCode, 1);
      assert.equal(sut.repositoryOverrideDecisions?.length, 2);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.failClosed, true);
      assert.match(sut.repositoryOverrideDecisions?.[0]?.errorMessage ?? "", /HTTP 503/u);
      assert.equal(sut.repositoryOverrideDecisions?.[1]?.nextTierId, "pause");
      assert.equal(sut.repositoryOverrideDecisions?.[1]?.appliedPatchCount, 3);
      assert.equal(secondRepoStore.applied.length, 3);
      assert.match(sut.summaryMarkdown, /fail-closed:.*HTTP 503/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("holds paused repo without writes when org runner state read fails even if overflow meter is healthy", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-org-read-error-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: FICTIONAL_FACTORY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Must stay paused if org state is unreadable",
          },
        ],
      }),
    );

    const repoStore = makeInMemoryStore("repository", FICTIONAL_FACTORY_REPO, {
      activeTierId: "pause",
      workflowsDisabled: "true",
      roleValues: {
        RUNNER_ROLE_LIGHT: "ubuntu-slim",
        RUNNER_ROLE_BUILD: "ubuntu-24.04-arm",
        RUNNER_ROLE_AGENT: "ubuntu-24.04-arm",
      },
    });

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
          variableStore: {
            scope: "organization",
            targetLabel: "melodic-software",
            async readRunnerState() {
              throw new Error("HTTP 502 org variable read error");
            },
            async applySpilloverPatches() {
              return 0;
            },
          },
          createRepoVariableStore: () => repoStore,
          overflowMeter: {
            adapterId: "ubicloud-invoice",
            async readOverflowBilling() {
              return { ok: true, configured: true, spendUsd: 5, source: "ubicloud" };
            },
          },
        },
      );

      assert.equal(sut.exitCode, 1);
      assert.equal(sut.decision.failClosed, true);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.failClosed, true);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.nextTierId, "pause");
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.changed, false);
      assert.equal(repoStore.applied.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("still pauses tripped override repo and surfaces exitCode 1 when org applyLiveEffects throws", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "failover-org-apply-error-"));
    const policyPath = path.join(tmpDir, "runner-tiers.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify({
        ...DEFAULT_POLICY,
        repositoryOverrides: [
          {
            repository: FICTIONAL_FACTORY_REPO,
            strategy: REPOSITORY_ROUTING_STRATEGIES.PREFER_OVERFLOW,
            reason: "Must pause even if org write fails",
          },
        ],
      }),
    );

    const repoStore = makeInMemoryStore("repository", FICTIONAL_FACTORY_REPO, {
      activeTierId: "tier-1-overflow",
      roleValues: requireOverflowTierTargets(DEFAULT_POLICY),
    });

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
          variableStore: {
            scope: "organization",
            targetLabel: "melodic-software",
            async readRunnerState() {
              return {
                activeTierId: "tier-0-ghec",
                roleValues: getPrimaryTier(DEFAULT_POLICY).roleTargets,
              };
            },
            async applySpilloverPatches() {
              throw new Error("Refused to create missing organization runner role variable");
            },
          },
          createRepoVariableStore: () => repoStore,
          primaryMeter: {
            async readPrimaryBilling() {
              return {
                ok: true,
                summary: {
                  privateSpendUsd: 260,
                  privateNetOverageUsd: 0,
                  privateMinutes: 65_000,
                  privateRowCount: 5,
                  publicExcludedRowCount: 0,
                  nonActionsExcludedRowCount: 0,
                  utilizationPercent: 86.67,
                  remainingBudgetUsd: 40,
                  projected30DaySpendUsd: 325,
                  elapsedDaysInMonth: 24,
                  spendByRepository: {},
                  datedSpend: [],
                  unresolvedRepositories: [],
                  isSimulated: false,
                },
              };
            },
          },
          overflowMeter: {
            adapterId: "ubicloud-invoice",
            async readOverflowBilling() {
              return { ok: true, configured: true, spendUsd: 42, source: "ubicloud" };
            },
          },
        },
      );

      assert.equal(sut.exitCode, 1);
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.nextTierId, "pause");
      assert.equal(sut.repositoryOverrideDecisions?.[0]?.appliedPatchCount, 3);
      assert.equal(repoStore.applied.length, 3);
      assert.match(sut.summaryMarkdown, /Org Apply Error/u);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
