import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { GitHubWorkflowDispatcher } from "./github-client.ts";
import { GitHubBillingMeter, parseUbicloudInvoiceSpend, UbicloudInvoiceMeter } from "./meters.ts";
import { loadFailoverPolicy, ProtectedRoleViolationError } from "./policy.ts";
import { ACTIVE_TIER_VARIABLE, SPILLOVER_ROLE_VARIABLES, TRANSITION_REASONS } from "./types.ts";
import {
  CANARY_VARIABLES,
  OrgVariableStore,
  parseTargetRepository,
  RepoVariableStore,
} from "./variable-store.ts";

const POLICY = loadFailoverPolicy();
const MID_MONTH_UTC = new Date("2026-06-15T12:00:00Z");

const REPO_VAR_PREFIX =
  "https://api.example.test/repos/melodic-software/ci-canary/actions/variables";

function handleRepoVariableRequest(
  repoVars: Map<string, { value: string; updated_at: string }>,
  method: string,
  url: string,
  rawBody: string | undefined,
): Response {
  assert.equal(url.includes("/orgs/"), false, `RepoVariableStore must never call ${url}`);
  const varName = url.startsWith(`${REPO_VAR_PREFIX}/`)
    ? decodeURIComponent(url.slice(REPO_VAR_PREFIX.length + 1))
    : undefined;

  if (method === "GET" && varName !== undefined) {
    const found = repoVars.get(varName);
    return found
      ? new Response(JSON.stringify(found), { status: 200 })
      : new Response(null, { status: 404 });
  }
  if (method === "POST" && url === REPO_VAR_PREFIX) {
    const parsed = JSON.parse(rawBody ?? "{}") as {
      name: string;
      value: string;
      visibility?: string;
    };
    assert.equal(parsed.visibility, undefined, "repo variable POST must not send visibility");
    repoVars.set(parsed.name, { value: parsed.value, updated_at: "2026-06-15T12:00:00Z" });
    return new Response(null, { status: 204 });
  }
  if (method === "PATCH" && varName !== undefined) {
    const parsed = JSON.parse(rawBody ?? "{}") as { value: string };
    repoVars.set(varName, { value: parsed.value, updated_at: "2026-06-15T12:05:00Z" });
    return new Response(null, { status: 204 });
  }
  if (method === "DELETE" && varName !== undefined) {
    return repoVars.delete(varName)
      ? new Response(null, { status: 204 })
      : new Response(null, { status: 404 });
  }
  return new Response("unexpected", { status: 500 });
}

describe("VariableStore adapters (OrgVariableStore & RepoVariableStore)", () => {
  test("RepoVariableStore reads, writes, and cleans ONLY /repos/... endpoints and never touches /orgs/...", async () => {
    const requests: Array<{ method: string; url: string; body?: string }> = [];
    const repoVars = new Map<string, { value: string; updated_at: string }>();
    const store = new RepoVariableStore("melodic-software", "ci-canary", {
      token: "org-token",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        requests.push({ method, url, ...(body === undefined ? {} : { body }) });
        return handleRepoVariableRequest(repoVars, method, url, body);
      },
    });

    const initial = await store.readRunnerState();
    assert.deepEqual(initial, { roleValues: {} });

    const applied = await store.applySpilloverPatches(
      SPILLOVER_ROLE_VARIABLES.map((variable) => ({
        variable,
        previousValue: "",
        nextValue: "ubicloud-standard-2",
      })),
      "tier-1-overflow",
    );
    assert.equal(applied, 3);
    assert.equal(repoVars.get(ACTIVE_TIER_VARIABLE)?.value, "tier-1-overflow");

    const loaded = await store.readRunnerState();
    assert.equal(loaded.activeTierId, "tier-1-overflow");
    assert.equal(loaded.roleValues.RUNNER_ROLE_LIGHT, "ubicloud-standard-2");

    repoVars.delete("RUNNER_ROLE_AGENT");
    const deleted = await store.cleanupCanaryVariables();
    assert.deepEqual(deleted, ["RUNNER_ROLE_LIGHT", "RUNNER_ROLE_BUILD", ACTIVE_TIER_VARIABLE]);
    assert.equal(repoVars.size, 0);

    const deleteTargets = requests
      .filter((req) => req.method === "DELETE")
      .map((req) => req.url.split("/").at(-1));
    assert.deepEqual(deleteTargets, [...CANARY_VARIABLES]);
  });

  test("OrgVariableStore and RepoVariableStore reject RUNNER_ROLE_HOSTED_* patches", async () => {
    const config = {
      token: "org-token",
      fetchImpl: async () => {
        throw new Error("network must not be called on protected role violation");
      },
    };
    const orgStore = new OrgVariableStore("melodic-software", config);
    const repoStore = new RepoVariableStore("melodic-software", "ci-canary", config);
    const badPatch = [
      {
        variable: "RUNNER_ROLE_HOSTED_LIGHT" as never,
        previousValue: "ubuntu-slim",
        nextValue: "ubicloud-standard-2",
      },
    ];
    await assert.rejects(
      () => orgStore.applySpilloverPatches(badPatch, "tier-1-overflow"),
      ProtectedRoleViolationError,
    );
    await assert.rejects(
      () => repoStore.applySpilloverPatches(badPatch, "tier-1-overflow"),
      ProtectedRoleViolationError,
    );
  });

  test("OrgVariableStore refuses missing RUNNER_ROLE_* and creates CI_BUDGET_ACTIVE_TIER with visibility private", async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    const existingRoles = new Set<string>(["RUNNER_ROLE_LIGHT", "RUNNER_ROLE_BUILD"]);
    const store = new OrgVariableStore("melodic-software", {
      token: "org-token",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/actions/variables/")) {
          const name = decodeURIComponent(url.split("/").at(-1) ?? "");
          return existingRoles.has(name)
            ? new Response(
                JSON.stringify({ value: "ubuntu-24.04", updated_at: "2026-06-01T00:00:00Z" }),
                {
                  status: 200,
                },
              )
            : new Response(null, { status: 404 });
        }
        if (method === "POST") {
          postBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 204 });
      },
    });

    await assert.rejects(
      () =>
        store.applySpilloverPatches(
          [{ variable: "RUNNER_ROLE_AGENT", previousValue: "", nextValue: "ubicloud-standard-2" }],
          "tier-1-overflow",
        ),
      /Refused to create missing organization runner role variable 'RUNNER_ROLE_AGENT'/u,
    );
    assert.deepEqual(postBodies, []);

    existingRoles.add("RUNNER_ROLE_AGENT");
    await store.applySpilloverPatches(
      [
        {
          variable: "RUNNER_ROLE_AGENT",
          previousValue: "ubuntu-24.04",
          nextValue: "ubicloud-standard-2",
        },
      ],
      "tier-1-overflow",
    );
    assert.deepEqual(postBodies, [
      { name: ACTIVE_TIER_VARIABLE, value: "tier-1-overflow", visibility: "private" },
    ]);
  });

  test("RepoVariableStore.cleanupCanaryVariables refuses deleting manual pins when CI_BUDGET_ACTIVE_TIER is absent", async () => {
    const deleteUrls: string[] = [];
    const repoVars = new Map<string, { value: string; updated_at: string }>([
      ["RUNNER_ROLE_LIGHT", { value: "custom-manual-pin", updated_at: "2026-06-01T00:00:00Z" }],
    ]);
    const store = new RepoVariableStore("melodic-software", "manual-pinned-repo", {
      token: "org-token",
      apiBaseUrl: "https://api.example.test",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "DELETE") {
          deleteUrls.push(url);
          return new Response(null, { status: 204 });
        }
        const name = decodeURIComponent(url.split("/").at(-1) ?? "");
        const found = repoVars.get(name);
        return found
          ? new Response(JSON.stringify(found), { status: 200 })
          : new Response(null, { status: 404 });
      },
    });

    await assert.rejects(
      () => store.cleanupCanaryVariables(),
      /CI_BUDGET_ACTIVE_TIER is absent while RUNNER_ROLE_LIGHT exist/u,
    );
    assert.deepEqual(deleteUrls, []);

    repoVars.clear();
    const cleanedWhenEmpty = await store.cleanupCanaryVariables();
    assert.deepEqual(cleanedWhenEmpty, []);
    assert.deepEqual(deleteUrls, []);
  });

  test("parseTargetRepository accepts bare repo or same-org owner/repo and rejects cross-org or malformed names", () => {
    assert.deepEqual(parseTargetRepository("melodic-software", "ci-canary"), {
      owner: "melodic-software",
      repo: "ci-canary",
    });
    assert.deepEqual(parseTargetRepository("melodic-software", "melodic-software/ci-canary"), {
      owner: "melodic-software",
      repo: "ci-canary",
    });
    assert.deepEqual(parseTargetRepository(undefined, "melodic-software/ci-canary"), {
      owner: "melodic-software",
      repo: "ci-canary",
    });
    assert.throws(
      () => parseTargetRepository("melodic-software", "other-org/ci-canary"),
      /Refused cross-organization target-repo/u,
    );
    assert.throws(() => parseTargetRepository(undefined, "ci-canary"), /requires organization/u);
    assert.throws(() => parseTargetRepository("melodic-software", "a/b/c"), /Invalid target-repo/u);
  });
});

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
        : { value: "ci-budget-paused", updated_at: "2026-12-28T09:00:00Z" };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response(null, { status: 204 });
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

  test("UbicloudInvoiceMeter parses invoice amounts defensively and skips network when unconfigured", async () => {
    assert.equal(parseUbicloudInvoiceSpend({ net_amount: 45.25 }), 45.25);
    assert.equal(parseUbicloudInvoiceSpend({ total_amount: "45.50" }), 45.5);
    assert.equal(parseUbicloudInvoiceSpend({ amount: "$48.75" }), 48.75);
    assert.equal(parseUbicloudInvoiceSpend({ invoice: { total_amount: 19.9 } }), 19.9);
    assert.throws(() => parseUbicloudInvoiceSpend({ status: "open" }), /missing a valid/u);
    assert.throws(() => parseUbicloudInvoiceSpend({ total_amount: -5 }), /missing a valid/u);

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
        configuredCalls.push({ url: String(input), auth: headers.get("authorization") });
        return new Response(JSON.stringify({ total_amount: "45.00" }), { status: 200 });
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
        url: "https://api.ubicloud.test/project/proj-123/invoice/current",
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

describe("Hollywood Principle, org simulation safety guard, and isolated canary drills", () => {
  test("UbicloudInvoiceMeter makes 0 calls in Tier 0 (< 85%) and trips to Pause at $45 when in Tier 1", async () => {
    let overflowCalls = 0;
    const overflowMeter = new UbicloudInvoiceMeter({
      token: "ubi-token",
      projectId: "proj-1",
      apiBaseUrl: "https://api.ubicloud.test",
      fetchImpl: async () => {
        overflowCalls += 1;
        return new Response(JSON.stringify({ net_amount: "45.00" }), { status: 200 });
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

  test("org-scope simulations ALWAYS force dry-run=true even when DRY_RUN=false", async () => {
    let orgWrites = 0;
    const orgStore = {
      scope: "organization" as const,
      targetLabel: "melodic-software",
      async readRunnerState() {
        return { roleValues: {} };
      },
      async applySpilloverPatches() {
        orgWrites += 1;
        return 3;
      },
    };

    for (const simEnv of [
      { SIMULATED_SPEND: "270" },
      { SIMULATED_SPEND: "270", TARGET_TIER: "tier-1-overflow" },
      { CURRENT_TIER_ID: "tier-1-overflow", SIMULATED_OVERFLOW_SPEND: "48" },
      { SIMULATED_OVERFLOW_SPEND: "48", TARGET_TIER: "pause" },
    ]) {
      const result = await runFailoverCli(
        parseCliOptionsFromEnv({
          DRY_RUN: "false",
          ORGANIZATION_NAME: "melodic-software",
          UTC_NOW: MID_MONTH_UTC.toISOString(),
          ...simEnv,
        }),
        {
          variableStore: orgStore,
          primaryMeter: {
            async readPrimaryBilling(policy, utcNow) {
              return { ok: true, summary: buildSimulatedBillingSummary(260, policy, utcNow) };
            },
          },
        },
      );
      assert.equal(result.dryRun, true);
      assert.equal(result.appliedPatchCount, 0);
      assert.equal(orgWrites, 0);
    }
  });

  test("target-repo canary drill allows live writes with simulated spend and cleans up all 4 variables", async () => {
    const appliedTiers: string[] = [];
    const cleanedVars: string[] = [];
    const repoStore = {
      scope: "repository" as const,
      targetLabel: "melodic-software/ci-canary",
      async readRunnerState() {
        return { roleValues: {} };
      },
      async applySpilloverPatches(_patches: readonly unknown[], nextTierId: string) {
        appliedTiers.push(nextTierId);
        return 3;
      },
      async cleanupCanaryVariables() {
        cleanedVars.push(...CANARY_VARIABLES);
        return CANARY_VARIABLES;
      },
    };

    const drillResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "false",
        ORGANIZATION_NAME: "melodic-software",
        TARGET_REPO: "ci-canary",
        SIMULATED_SPEND: "260",
        SIMULATED_OVERFLOW_SPEND: "10",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      { variableStore: repoStore },
    );
    assert.equal(drillResult.dryRun, false);
    assert.equal(drillResult.decision.nextTierId, "tier-1-overflow");
    assert.equal(drillResult.appliedPatchCount, 3);
    assert.deepEqual(appliedTiers, ["tier-1-overflow"]);

    const cleanupResult = await runFailoverCli(
      parseCliOptionsFromEnv({
        DRY_RUN: "false",
        ORGANIZATION_NAME: "melodic-software",
        TARGET_REPO: "ci-canary",
        CLEANUP_CANARY: "true",
        UTC_NOW: MID_MONTH_UTC.toISOString(),
      }),
      { variableStore: repoStore },
    );
    assert.equal(cleanupResult.exitCode, 0);
    assert.deepEqual(cleanupResult.cleanedCanaryVariables, [...CANARY_VARIABLES]);
    assert.deepEqual(cleanedVars, [...CANARY_VARIABLES]);
  });

  test("cleanup-canary refuses when target-repo is empty and options-json rejects secret keys", async () => {
    await assert.rejects(
      () =>
        runFailoverCli(
          parseCliOptionsFromEnv({
            DRY_RUN: "false",
            CLEANUP_CANARY: "true",
            ORGANIZATION_NAME: "melodic-software",
          }),
        ),
      /Refused cleanup-canary: target-repo must be set/u,
    );

    assert.throws(
      () =>
        parseCliOptionsFromEnv({
          OPTIONS_JSON: JSON.stringify({ "billing-token": "leaked" }),
        }),
      /Secret input "billing-token" must be passed as a dedicated input/u,
    );

    const parsedFromJson = parseCliOptionsFromEnv({
      OPTIONS_JSON: JSON.stringify({
        enterprise: "melodic-ent",
        "target-repo": "ci-canary",
        "simulated-spend": 265,
        "simulated-overflow-spend": 47,
        "overflow-meter-project-id": "proj-42",
        "cleanup-canary": false,
      }),
    });
    assert.equal(parsedFromJson.enterprise, "melodic-ent");
    assert.equal(parsedFromJson.targetRepo, "ci-canary");
    assert.equal(parsedFromJson.simulatedSpendUsd, 265);
    assert.equal(parsedFromJson.simulatedOverflowSpendUsd, 47);
    assert.equal(parsedFromJson.overflowMeterProjectId, "proj-42");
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
    const visResult = await runFailoverCli(parseCliOptionsFromEnv(janEnv), {
      variableStore: {
        scope: "organization",
        targetLabel: "melodic-software",
        async readRunnerState() {
          return { activeTierId: "pause", activeTierSince: MID_MONTH_UTC, roleValues: {} };
        },
        async applySpilloverPatches() {
          throw new Error("must not write on unresolved visibility");
        },
      },
      primaryMeter: unknownVisMeter,
    });
    assert.equal(visResult.decision.failClosed, true);
    assert.equal(visResult.appliedPatchCount, 0);
    assert.match(visResult.decision.alerts[0]?.message ?? "", /unknown-repository-visibility/u);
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
        variableStore: {
          scope: "organization",
          targetLabel: "melodic-software",
          async readRunnerState() {
            return {
              activeTierId: "tier-1-overflow",
              activeTierSince: new Date("2026-06-10T00:00:00Z"),
              roleValues: {},
            };
          },
          async applySpilloverPatches() {
            return 3;
          },
        },
        primaryMeter: {
          async readPrimaryBilling() {
            return { ok: false, errorCode: "http-503", errorMessage: "GitHub billing down" };
          },
        },
        overflowMeter: {
          adapterId: "ubicloud-invoice",
          async readOverflowBilling() {
            overflowQueries += 1;
            return { ok: true, configured: true, spendUsd: 45, source: "ubicloud-invoice" };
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
          async readOverflowBilling() {
            mismatchedCalled += 1;
            return { ok: true, configured: true, spendUsd: 0, source: "wrong-adapter" };
          },
        },
      },
    );
    assert.equal(mismatchedCalled, 0);
    assert.equal(mismatchResult.decision.nextTierId, "pause");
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
        variableStore: {
          scope: "organization",
          targetLabel: "melodic-software",
          async readRunnerState() {
            return {
              activeTierId: "pause",
              activeTierSince: new Date("2026-06-28T09:00:00Z"),
              roleValues: {
                RUNNER_ROLE_LIGHT: "ci-budget-paused",
                RUNNER_ROLE_BUILD: "ci-budget-paused",
                RUNNER_ROLE_AGENT: "ci-budget-paused",
              },
            };
          },
          async applySpilloverPatches() {
            throw new Error("must not reset to Tier 0 when new month spend already exceeds trip");
          },
        },
        primaryMeter: {
          async readPrimaryBilling(policy, utcNow) {
            return { ok: true, summary: buildSimulatedBillingSummary(260, policy, utcNow) };
          },
        },
      },
    );
    assert.equal(overTripRollover.decision.nextTierId, "pause");
    assert.equal(overTripRollover.decision.changed, false);
    assert.notEqual(overTripRollover.decision.reason, TRANSITION_REASONS.MONTHLY_UTC_RESET);
    assert.equal(overTripRollover.appliedPatchCount, 0);
  });
});
