import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { listOrgRepositoryVisibility } from "./github-client.ts";
import { findTierById, getPrimaryTier, loadFailoverPolicy } from "./policy.ts";
import { planFreshEventRequeues } from "./requeue.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import type { FailoverDecision, FailoverPolicy } from "./types.ts";

const POLICY = loadFailoverPolicy();
const UTC_NOW = new Date("2026-06-15T12:00:00Z");
const HELD_TIER = findTierById(POLICY, "pause");

function evaluate(
  policy: FailoverPolicy,
  overrides: Partial<Parameters<typeof evaluateFailoverTransition>[0]>,
): FailoverDecision {
  return evaluateFailoverTransition({
    policy,
    currentTierId: "pause",
    currentRoleValues: {},
    utcNow: UTC_NOW,
    billing: {
      ok: true,
      summary: buildSimulatedBillingSummary(260, policy, UTC_NOW),
    },
    ...overrides,
  });
}

const heldDecisionJson = (decision: Partial<FailoverDecision>): string =>
  JSON.stringify({
    previousTierId: "pause",
    nextTierId: "pause",
    nextTierDisplayName: HELD_TIER?.displayName,
    changed: false,
    overrideApplied: false,
    failClosed: true,
    reason: decision.reason,
    patches: [],
    alerts: decision.alerts,
    metrics: decision.metrics,
    hostedRolesUntouched: true,
  });

describe("serialized decision", () => {
  test("a billing error holds the current tier", () => {
    const decision = evaluate(POLICY, {
      billing: {
        ok: false,
        errorCode: "http-503",
        errorMessage: "Service Unavailable",
      },
    });
    assert.equal(
      JSON.stringify(decision),
      heldDecisionJson({
        reason: "fail-closed-billing-error",
        alerts: [
          {
            severity: "critical",
            code: "billing-api-unavailable",
            message:
              "Billing API error (http-503): Service Unavailable. Holding current tier 'pause' (fail-closed; no escalation).",
          },
        ],
        metrics: {
          privateSpendUsd: null,
          utilizationPercent: null,
          projected30DaySpendUsd: null,
          remainingBudgetUsd: null,
          protectedReserveUsd: 45,
          overflowSpendUsd: null,
          utcDateIso: "2026-06-15T12:00:00.000Z",
        },
      }),
    );
  });

  test("an unknown override target holds the current tier", () => {
    const decision = evaluate(POLICY, {
      manualOverride: { targetTierId: "nowhere" },
    });
    assert.equal(
      JSON.stringify(decision),
      heldDecisionJson({
        reason: "fail-closed-invalid-override",
        alerts: [
          {
            severity: "critical",
            code: "invalid-manual-override",
            message:
              "Unknown target tier 'nowhere'; holding 'pause'. Valid tiers: tier-0-ghec, tier-1-overflow, pause.",
          },
        ],
        metrics: {
          privateSpendUsd: 260,
          utilizationPercent: 86.6667,
          projected30DaySpendUsd: 520,
          remainingBudgetUsd: 40,
          protectedReserveUsd: 45,
          overflowSpendUsd: null,
          utcDateIso: "2026-06-15T12:00:00.000Z",
        },
      }),
    );
  });

  test("a tripped primary tier hands over to capped overflow and then cascades to pause", () => {
    const primary = getPrimaryTier(POLICY);
    const scenarios = [
      { spendUsd: 250, overflowSpendUsd: 0 },
      { spendUsd: 260, overflowSpendUsd: 39.99 },
      { spendUsd: 280, overflowSpendUsd: 40 },
    ];
    const outcomes = scenarios.map(({ spendUsd, overflowSpendUsd }) => {
      const { nextTierId, reason, alerts } = evaluate(POLICY, {
        currentTierId: primary.id,
        billing: {
          ok: true,
          summary: buildSimulatedBillingSummary(spendUsd, POLICY, UTC_NOW),
        },
        overflowBilling: {
          ok: true,
          configured: true,
          spendUsd: overflowSpendUsd,
          source: "ubicloud-invoice",
        },
      });
      return [nextTierId, reason, ...alerts.map(({ code }) => code)];
    });
    assert.deepEqual(outcomes, [
      [primary.id, "steady"],
      ["tier-1-overflow", "budget-threshold-tripped", "primary-budget-tripped"],
      [
        "pause",
        "overflow-cap-tripped",
        "primary-budget-hard-alert",
        "primary-budget-tripped",
        "overflow-cap-tripped",
        "non-secret-roles-paused",
      ],
    ]);
  });
});

test("a skipped requeue is serialized with its key, source and reason", () => {
  const { skipped } = planFreshEventRequeues([
    {
      repo: "example/app",
      workflowId: 7,
      runId: 1,
      headSha: "abc",
      headBranch: "main",
      conclusion: "success",
      supportsWorkflowDispatch: true,
      jobs: [],
    },
  ]);
  assert.equal(
    JSON.stringify(skipped),
    '[{"key":"example/app::7::abc","repo":"example/app","workflowId":7,"sourceRunId":1,"reason":"not-failure"}]',
  );
});

test("the repository list follows the next link among several links and stops without one", async () => {
  const requested: string[] = [];
  const base = "https://api.example.test";
  const first = `${base}/orgs/example/repos?per_page=100&type=all`;
  const pages = new Map([
    [first, `<${base}/last>; rel="last", <${base}/two>; rel="next"`],
    [`${base}/two`, `<${first}>; rel="prev", <${first}>; rel="first"`],
  ]);
  await listOrgRepositoryVisibility(
    {
      token: "test",
      apiBaseUrl: base,
      fetchImpl: async (input) => {
        const url = String(input);
        requested.push(url);
        return new Response("[]", {
          status: 200,
          headers: { link: pages.get(url) ?? "" },
        });
      },
    },
    "example",
  );
  assert.deepEqual(requested, [first, `${base}/two`]);
});

test("an error message of several lines stays one annotation", () => {
  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "cli.ts")],
    { encoding: "utf8", env: { UTC_NOW: "first\nsecond" } },
  );
  assert.equal(status, 1);
  assert.match(
    stderr,
    /^::error::reconcile-ci-budget-failover: Invalid UTC timestamp 'first%0Asecond'$/mu,
  );
});

test("a run that turns the switch off again shows a warning on a green run", () => {
  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "cli.ts")],
    {
      encoding: "utf8",
      env: { SIMULATED_SPEND: "0", CURRENT_TIER_ID: "pause", TARGET_TIER: "tier-0-ghec" },
    },
  );
  assert.equal(status, 0);
  assert.match(stderr, /^::warning::reconcile-ci-budget-failover: WORKFLOWS_DISABLED is off/mu);
});

test("a run that cannot decide fails and says why in an annotation", () => {
  const { status, stderr } = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "cli.ts")],
    { encoding: "utf8", env: { SIMULATED_SPEND: "100", TARGET_TIER: "nowhere" } },
  );
  assert.equal(status, 1);
  assert.match(
    stderr,
    /^::error::reconcile-ci-budget-failover: Unknown target tier 'nowhere'; holding 'tier-0-ghec'/mu,
  );
});
