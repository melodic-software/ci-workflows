import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { GitHubWorkflowDispatcher } from "./github-client.ts";
import { GitHubBillingMeter, parseUbicloudInvoiceSpend, UbicloudInvoiceMeter } from "./meters.ts";
import { loadFailoverPolicy } from "./policy.ts";
import { ACTIVE_TIER_VARIABLE, TRANSITION_REASONS } from "./types.ts";
import { OrgVariableStore } from "./variable-store.ts";

const POLICY = loadFailoverPolicy();
const MID_MONTH_UTC = new Date("2026-06-15T12:00:00Z");

function respondDualTokenRequest(url: string, method: string, usageResponse: string): Response {
  if (url.includes("/settings/billing/usage")) return new Response(usageResponse, { status: 200 });
  if (url.includes("/orgs/melodic-software/repos")) {
    return new Response(JSON.stringify([{ name: "private-repo", private: true }]), { status: 200 });
  }
  if (method === "GET" && url.includes("/actions/variables/")) {
    const value = url.endsWith(`/${ACTIVE_TIER_VARIABLE}`) ? "tier-0-ghec" : "ubuntu-24.04";
    return new Response(JSON.stringify({ value, updated_at: "2026-06-01T00:05:00Z" }), {
      status: 200,
    });
  }
  return new Response(null, { status: 204 });
}

function createActiveTierMockFetch(
  variable: Readonly<Record<string, string>>,
  dispatches: Array<{ method: string; url: string }>,
): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/dispatches") || url.includes("/rerun")) {
      dispatches.push({ method, url });
      return new Response(null, { status: 204 });
    }
    if (url.includes("/settings/billing/usage")) {
      return new Response(JSON.stringify({ usageItems: [] }), { status: 200 });
    }
    if (url.includes("/orgs/melodic-software/repos")) {
      return new Response("[]", { status: 200 });
    }
    if (method === "GET" && url.includes("/actions/variables/")) {
      const body = url.endsWith(`/${ACTIVE_TIER_VARIABLE}`)
        ? variable
        : { value: "ubicloud-standard-2", updated_at: "2026-12-28T09:00:00Z" };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
}

function createStaticOrgStore(
  activeTierId: string,
  activeTierSince: Date,
  roleValues: Record<string, string>,
  onWrite: () => Promise<number>,
) {
  return {
    scope: "organization" as const,
    targetLabel: "melodic-software",
    readRunnerState: async () => ({
      activeTierId,
      activeTierSince,
      roleValues,
      ...(activeTierId === "pause" ? { workflowsDisabled: "true" } : {}),
    }),
    applySpilloverPatches: onWrite,
  };
}

describe("Primary & Overflow Budget Meters", () => {
  test("GitHubBillingMeter uses enterprise endpoint when set and falls back to org endpoint when empty", async () => {
    const requested: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("/settings/billing/usage")) {
        return new Response(
          JSON.stringify({
            usageItems: [
              {
                product: "Actions",
                quantity: 1000,
                unitType: "Minutes",
                grossAmount: 120,
                discountAmount: 120,
                netAmount: 0,
                repositoryName: "private-core",
                repositoryVisibility: "private",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("[]", { status: 200 });
    };

    const entMeter = new GitHubBillingMeter({
      token: "org-tok",
      enterprise: "melodic-ent",
      organization: "melodic-software",
      apiBaseUrl: "https://api.example.test",
      fetchImpl,
      repositoryVisibilityByName: {},
    });
    const entSnap = await entMeter.readPrimaryBilling(POLICY, MID_MONTH_UTC);
    assert.equal(entSnap.ok, true);

    const orgMeter = new GitHubBillingMeter({
      token: "org-tok",
      enterprise: "",
      organization: "melodic-software",
      apiBaseUrl: "https://api.example.test",
      fetchImpl,
      repositoryVisibilityByName: {},
    });
    const orgSnap = await orgMeter.readPrimaryBilling(POLICY, MID_MONTH_UTC);
    assert.equal(orgSnap.ok, true);

    assert.deepEqual(requested, [
      "https://api.example.test/enterprises/melodic-ent/settings/billing/usage?year=2026&month=6&product=actions",
      "https://api.example.test/orgs/melodic-software/settings/billing/usage?year=2026&month=6&product=actions",
    ]);
  });

  test("least-privilege dual tokens: billingToken hits billing endpoint while token hits repos and variables", async () => {
    const authByEndpoint = new Map<string, string>();
    const usageResponse = JSON.stringify({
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
      ],
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      authByEndpoint.set(url, new Headers(init?.headers).get("authorization") ?? "");
      return respondDualTokenRequest(url, init?.method ?? "GET", usageResponse);
    };

    const orgConfig = {
      token: "org-scoped-app-token",
      apiBaseUrl: "https://api.example.test",
      fetchImpl,
    };
    const result = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "false",
        ENTERPRISE_SLUG: "melodic-ent",
        ORGANIZATION_NAME: "melodic-software",
        FAILOVER_TOKEN: "org-scoped-app-token",
        BILLING_TOKEN: "enterprise-billing-app-token",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      {
        variableStore: new OrgVariableStore("melodic-software", orgConfig),
        primaryMeter: new GitHubBillingMeter({
          token: "org-scoped-app-token",
          billingToken: "enterprise-billing-app-token",
          enterprise: "melodic-ent",
          organization: "melodic-software",
          apiBaseUrl: "https://api.example.test",
          fetchImpl,
        }),
        overflowMeter: new UbicloudInvoiceMeter({ fetchImpl }),
        workflowDispatcher: new GitHubWorkflowDispatcher(orgConfig),
      },
    );

    assert.equal(result.decision.nextTierId, "tier-1-overflow");
    assert.equal(result.appliedPatchCount, 3);

    const billingAuth = [...authByEndpoint.entries()].find(([url]) =>
      url.includes("/enterprises/melodic-ent/settings/billing/usage"),
    )?.[1];
    const repoListAuth = [...authByEndpoint.entries()].find(([url]) =>
      url.includes("/orgs/melodic-software/repos"),
    )?.[1];
    const variableAuths = [...authByEndpoint.entries()]
      .filter(([url]) => url.includes("/orgs/melodic-software/actions/variables"))
      .map(([, auth]) => auth);

    assert.equal(billingAuth, "Bearer enterprise-billing-app-token");
    assert.equal(repoListAuth, "Bearer org-scoped-app-token");
    assert.ok(variableAuths.length > 0);
    assert.equal(
      variableAuths.every((auth) => auth === "Bearer org-scoped-app-token"),
      true,
    );
  });

  test("UbicloudInvoiceMeter parses real Ubicloud InvoiceApi contract and skips network when unconfigured", async () => {
    assert.equal(
      parseUbicloudInvoiceSpend({
        status: "current",
        begin_time: "2026-06-01T00:00:00Z",
        end_time: "2026-07-01T00:00:00Z",
        subtotal: 47.5,
        discount: 0,
        credit: 2.5,
        tax: 0,
        total: 45,
        charge_currency: "USD",
        charge_amount_cents: 4500,
        projected_total: 52.1,
      }),
      45,
    );
    assert.equal(parseUbicloudInvoiceSpend({ total: "45.25" }), 45.25);
    assert.equal(parseUbicloudInvoiceSpend({ net_amount: 45.25 }), 45.25);
    assert.equal(parseUbicloudInvoiceSpend({ total_amount: "45.50" }), 45.5);
    assert.equal(parseUbicloudInvoiceSpend({ amount: "$48.75" }), 48.75);
    assert.equal(parseUbicloudInvoiceSpend({ invoice: { total: 19.9 } }), 19.9);
    assert.throws(() => parseUbicloudInvoiceSpend({ status: "current" }), /missing a valid/u);
    assert.throws(() => parseUbicloudInvoiceSpend({ total: -5 }), /missing a valid/u);

    let called = 0;
    const unconfiguredMeter = new UbicloudInvoiceMeter({
      fetchImpl: async () => {
        called += 1;
        return new Response("{}", { status: 200 });
      },
    });
    const unconfiguredSnap = await unconfiguredMeter.readOverflowBilling(MID_MONTH_UTC);
    assert.deepEqual(unconfiguredSnap, {
      ok: true,
      configured: false,
      spendUsd: null,
      source: "ubicloud-invoice",
    });
    assert.equal(called, 0);

    const configuredCalls: Array<{ url: string; auth: string | null }> = [];
    const configuredMeter = new UbicloudInvoiceMeter({
      token: "ubi-secret",
      projectId: "proj-123",
      apiBaseUrl: "https://api.ubicloud.test",
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        configuredCalls.push({
          url: String(input),
          auth: headers.get("authorization"),
        });
        return new Response(
          JSON.stringify({
            status: "current",
            subtotal: 47.5,
            discount: 0,
            credit: 2.5,
            tax: 0,
            total: 45,
            projected_total: 52,
          }),
          {
            status: 200,
          },
        );
      },
    });
    const configuredSnap = await configuredMeter.readOverflowBilling(MID_MONTH_UTC);
    assert.deepEqual(configuredSnap, {
      ok: true,
      configured: true,
      spendUsd: 45,
      source: "ubicloud-invoice",
    });
    assert.deepEqual(configuredCalls, [
      {
        url: "https://api.ubicloud.test/project/proj-123/billing/invoice/current",
        auth: "Bearer ubi-secret",
      },
    ]);

    const errorMeter = new UbicloudInvoiceMeter({
      token: "ubi-secret",
      projectId: "proj-secret-id-999",
      apiBaseUrl: "https://api.ubicloud.test",
      fetchImpl: async () => new Response("sensitive internal body", { status: 429 }),
    });
    const errorSnap = await errorMeter.readOverflowBilling(MID_MONTH_UTC);
    assert.equal(errorSnap.ok, false);
    if (!errorSnap.ok) {
      assert.equal(errorSnap.errorCode, "http-429");
      assert.equal(errorSnap.errorMessage.includes("proj-secret-id-999"), false);
      assert.equal(errorSnap.errorMessage.includes("sensitive internal body"), false);
      assert.match(errorSnap.errorMessage, /HTTP 429/u);
    }

    const networkErrorMeter = new UbicloudInvoiceMeter({
      token: "ubi-secret",
      projectId: "proj-secret-id-999",
      apiBaseUrl: "https://api.ubicloud.test",
      fetchImpl: async () => {
        throw new Error(
          "connect ECONNREFUSED https://api.ubicloud.test/project/proj-secret-id-999",
        );
      },
    });
    const networkSnap = await networkErrorMeter.readOverflowBilling(MID_MONTH_UTC);
    assert.equal(networkSnap.ok, false);
    if (!networkSnap.ok) {
      assert.equal(networkSnap.errorMessage.includes("proj-secret-id-999"), false);
      assert.equal(networkSnap.errorMessage.includes("ubi-secret"), false);
    }
  });
});

describe("Hollywood Principle, month rollover, and primary outage fail-closed guards", () => {
  test("UbicloudInvoiceMeter makes 0 calls in Tier 0 (< 85%) and trips to Pause at $40 when in Tier 1", async () => {
    let overflowCalls = 0;
    const overflowMeter = new UbicloudInvoiceMeter({
      token: "ubi-token",
      projectId: "proj-1",
      apiBaseUrl: "https://api.ubicloud.test",
      fetchImpl: async () => {
        overflowCalls += 1;
        return new Response(JSON.stringify({ net_amount: "40.00" }), {
          status: 200,
        });
      },
    });

    const tier0Result = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "true",
        SIMULATED_SPEND: "200",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      { overflowMeter },
    );
    assert.equal(tier0Result.decision.nextTierId, "tier-0-ghec");
    assert.equal(overflowCalls, 0, "must never call UbicloudInvoiceMeter in Tier 0");

    const tier1Result = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "true",
        CURRENT_TIER_ID: "tier-1-overflow",
        SIMULATED_SPEND: "260",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      { overflowMeter },
    );
    assert.equal(overflowCalls, 1);
    assert.equal(tier1Result.decision.nextTierId, "pause");
    assert.equal(tier1Result.decision.reason, TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED);
  });

  test("live mode resets on new UTC month from active tier updated_at, fails closed on bad updated_at or unknown visibility, and dispatches workflow_dispatch", async () => {
    const dispatches: Array<{ method: string; url: string }> = [];
    const fetchWithActiveTier = (variable: Readonly<Record<string, string>>): typeof fetch =>
      createActiveTierMockFetch(variable, dispatches);

    const janEnv = {
      DRY_RUN: "false",
      ENTERPRISE_SLUG: "melodic-ent",
      ORGANIZATION_NAME: "melodic-software",
      FAILOVER_TOKEN: "org-tok",
      UTC_NOW: "2027-01-02T06:00:00Z",
    };

    const resetFetch = fetchWithActiveTier({
      value: "tier-1-overflow",
      updated_at: "2026-12-28T09:00:00Z",
    });
    const resetConfig = {
      token: "org-tok",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: resetFetch,
    };
    const resetResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        ...janEnv,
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
      }),
      {
        variableStore: new OrgVariableStore("melodic-software", resetConfig),
        primaryMeter: new GitHubBillingMeter({
          token: "org-tok",
          enterprise: "melodic-ent",
          organization: "melodic-software",
          apiBaseUrl: "https://api.example.test",
          fetchImpl: resetFetch,
        }),
        workflowDispatcher: new GitHubWorkflowDispatcher(resetConfig),
      },
    );
    assert.equal(resetResult.decision.nextTierId, "tier-0-ghec");
    assert.equal(resetResult.decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
    assert.equal(resetResult.appliedPatchCount, 3);
    assert.equal(resetResult.dispatchedRequeueCount, 1);
    assert.equal(
      dispatches.some(
        (req) =>
          req.method === "POST" &&
          req.url.endsWith("/actions/workflows/pr-require-checks.yml/dispatches"),
      ),
      true,
    );
    assert.equal(
      dispatches.some((req) => req.url.includes("/rerun")),
      false,
    );

    for (const badVar of [{ value: "pause" }, { value: "pause", updated_at: "not a date" }]) {
      const badFetch = fetchWithActiveTier(badVar);
      const badConfig = {
        token: "org-tok",
        apiBaseUrl: "https://api.example.test",
        fetchImpl: badFetch,
      };
      const badResult = await runFailoverCli(parseCliOptionsFromEnv(janEnv), {
        variableStore: new OrgVariableStore("melodic-software", badConfig),
        primaryMeter: new GitHubBillingMeter({
          token: "org-tok",
          enterprise: "melodic-ent",
          organization: "melodic-software",
          apiBaseUrl: "https://api.example.test",
          fetchImpl: badFetch,
        }),
      });
      assert.equal(badResult.decision.failClosed, true);
      assert.equal(badResult.appliedPatchCount, 0);
      assert.match(
        badResult.decision.alerts[0]?.message ?? "",
        /org-state-unavailable.*updated_at/u,
      );
    }

    const unknownVisMeter = new GitHubBillingMeter({
      token: "org-tok",
      enterprise: "melodic-ent",
      organization: "melodic-software",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: async (input) => {
        if (String(input).includes("/settings/billing/usage")) {
          return new Response(
            JSON.stringify({
              usageItems: [
                {
                  product: "Actions",
                  quantity: 5000,
                  unitType: "Minutes",
                  grossAmount: 260,
                  repositoryName: "unlisted-private-repo",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([{ name: "other-repo", private: false }]), {
          status: 200,
        });
      },
    });
    for (const visibility of ["private", "public"]) {
      const visResult = await runFailoverCli(
        parseCliOptionsFromEnv({ ...janEnv, REPOSITORY_VISIBILITY: visibility }),
        {
          variableStore: createStaticOrgStore("tier-0-ghec", MID_MONTH_UTC, {}, async () => 3),
          primaryMeter: unknownVisMeter,
        },
      );
      assert.equal(visResult.exitCode, 0);
      assert.equal(visResult.decision.metrics.privateSpendUsd, 260);
      assert.equal(visResult.decision.nextTierId, "tier-1-overflow");
      assert.match(visResult.decision.alerts.at(-1)?.message ?? "", /Counted as private/u);
      const log = visResult.summaryMarkdown + visResult.outputsText;
      assert.equal(log.includes("unlisted-private-repo"), visibility === "private");
    }
  });

  test("CLI still enforces overflow cap during primary billing outage, fails closed on meter mismatch, and holds over-trip month rollover", async () => {
    let overflowQueries = 0;
    const outageResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "true",
        ORGANIZATION_NAME: "melodic-software",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      {
        variableStore: createStaticOrgStore(
          "tier-1-overflow",
          new Date("2026-06-10T00:00:00Z"),
          {},
          async () => 3,
        ),
        primaryMeter: {
          readPrimaryBilling: async () => ({
            ok: false,
            errorCode: "http-503",
            errorMessage: "GitHub billing down",
          }),
        },
        overflowMeter: {
          adapterId: "ubicloud-invoice",
          readOverflowBilling: async () => {
            overflowQueries += 1;
            return {
              ok: true,
              configured: true,
              spendUsd: 40,
              source: "ubicloud-invoice",
            };
          },
        },
      },
    );
    assert.equal(overflowQueries, 1);
    assert.equal(outageResult.decision.nextTierId, "pause");
    assert.equal(outageResult.decision.reason, TRANSITION_REASONS.OVERFLOW_CAP_TRIPPED);

    let mismatchedCalled = 0;
    const mismatchResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "true",
        SIMULATED_SPEND: "260",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      {
        overflowMeter: {
          adapterId: "wrong-adapter",
          readOverflowBilling: async () => {
            mismatchedCalled += 1;
            return {
              ok: true,
              configured: true,
              spendUsd: 0,
              source: "wrong-adapter",
            };
          },
        },
      },
    );
    assert.equal(mismatchedCalled, 0);
    assert.equal(mismatchResult.decision.nextTierId, "tier-0-ghec");
    assert.equal(mismatchResult.exitCode, 1);
    assert.equal(
      mismatchResult.decision.reason,
      TRANSITION_REASONS.FAIL_CLOSED_OVERFLOW_METER_ERROR,
    );

    const overTripRollover = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "false",
        ORGANIZATION_NAME: "melodic-software",
        UTC_NOW: "2026-07-02T06:00:00Z",
      }),
      {
        variableStore: createStaticOrgStore(
          "pause",
          new Date("2026-06-28T09:00:00Z"),
          {
            RUNNER_ROLE_LIGHT: "ubuntu-slim",
            RUNNER_ROLE_BUILD: "ubuntu-24.04-arm",
            RUNNER_ROLE_AGENT: "ubuntu-24.04-arm",
          },
          async () => {
            throw new Error("must not reset to Tier 0 when new month spend already exceeds trip");
          },
        ),
        primaryMeter: {
          readPrimaryBilling: async (policy, utcNow) => ({
            ok: true,
            summary: buildSimulatedBillingSummary(260, policy, utcNow),
          }),
        },
      },
    );
    assert.equal(overTripRollover.decision.nextTierId, "pause");
    assert.equal(overTripRollover.decision.changed, false);
    assert.notEqual(overTripRollover.decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
    assert.equal(overTripRollover.appliedPatchCount, 0);
  });
});
