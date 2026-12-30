import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { ProtectedRoleViolationError } from "./policy.ts";
import { ACTIVE_TIER_VARIABLE, SPILLOVER_ROLE_VARIABLES } from "./types.ts";
import {
  CANARY_VARIABLES,
  OrgVariableStore,
  parseTargetRepository,
  RepoVariableStore,
} from "./variable-store.ts";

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
    repoVars.set(parsed.name, {
      value: parsed.value,
      updated_at: "2026-06-15T12:00:00Z",
    });
    return new Response(null, { status: 204 });
  }
  if (method === "PATCH" && varName !== undefined) {
    const parsed = JSON.parse(rawBody ?? "{}") as { value: string };
    repoVars.set(varName, {
      value: parsed.value,
      updated_at: "2026-06-15T12:05:00Z",
    });
    return new Response(null, { status: 204 });
  }
  if (method === "DELETE" && varName !== undefined) {
    return repoVars.delete(varName)
      ? new Response(null, { status: 204 })
      : new Response(null, { status: 404 });
  }
  return new Response("unexpected", { status: 500 });
}

function createRecordingOrgStore(onWrite: () => void) {
  return {
    scope: "organization" as const,
    targetLabel: "melodic-software",
    readRunnerState: async () => ({ roleValues: {} }),
    applySpilloverPatches: async () => {
      onWrite();
      return 3;
    },
  };
}

function createRecordingCanaryRepoStore(appliedTiers: string[], cleanedVars: string[]) {
  return {
    scope: "repository" as const,
    targetLabel: "melodic-software/ci-canary",
    readRunnerState: async () => ({ roleValues: {} }),
    applySpilloverPatches: async (_patches: readonly unknown[], nextTierId: string) => {
      appliedTiers.push(nextTierId);
      return 3;
    },
    cleanupCanaryVariables: async () => {
      cleanedVars.push(...CANARY_VARIABLES);
      return CANARY_VARIABLES;
    },
  };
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
      "keep",
    );
    assert.equal(applied, 3);
    assert.equal(repoVars.get(ACTIVE_TIER_VARIABLE)?.value, "tier-1-overflow");

    const loaded = await store.readRunnerState();
    assert.equal(loaded.activeTierId, "tier-1-overflow");
    assert.equal(loaded.roleValues.RUNNER_ROLE_LIGHT, "ubicloud-standard-2");

    repoVars.delete("RUNNER_ROLE_AGENT");
    const deleted = await store.cleanupCanaryVariables("pause");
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
      () => orgStore.applySpilloverPatches(badPatch, "tier-1-overflow", "keep"),
      ProtectedRoleViolationError,
    );
    await assert.rejects(
      () => repoStore.applySpilloverPatches(badPatch, "tier-1-overflow", "keep"),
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
                JSON.stringify({
                  value: "ubuntu-24.04",
                  updated_at: "2026-06-01T00:00:00Z",
                }),
                { status: 200 },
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
          [
            {
              variable: "RUNNER_ROLE_AGENT",
              previousValue: "",
              nextValue: "ubicloud-standard-2",
            },
          ],
          "tier-1-overflow",
          "keep",
        ),
      /Refused to create missing organization variable 'RUNNER_ROLE_AGENT'/u,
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
      "keep",
    );
    assert.deepEqual(postBodies, [
      {
        name: ACTIVE_TIER_VARIABLE,
        value: "tier-1-overflow",
        visibility: "private",
      },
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
      () => store.cleanupCanaryVariables("pause"),
      /CI_BUDGET_ACTIVE_TIER is absent while RUNNER_ROLE_LIGHT exist/u,
    );
    assert.deepEqual(deleteUrls, []);

    repoVars.clear();
    const cleanedWhenEmpty = await store.cleanupCanaryVariables("pause");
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

describe("Org simulation safety guard and isolated canary drills", () => {
  test("org-scope simulations ALWAYS force dry-run=true even when DRY_RUN=false", async () => {
    let orgWrites = 0;
    const orgStore = createRecordingOrgStore(() => {
      orgWrites += 1;
    });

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
            readPrimaryBilling: async (policy, utcNow) => ({
              ok: true,
              summary: buildSimulatedBillingSummary(260, policy, utcNow),
            }),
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
    const repoStore = createRecordingCanaryRepoStore(appliedTiers, cleanedVars);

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
});
