import assert from "node:assert/strict";
import { test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { getPrimaryTier, loadFailoverPolicy } from "./policy.ts";
import { ACTIVE_TIER_VARIABLE, WORKFLOWS_SWITCH_VARIABLE } from "./types.ts";
import { OrgVariableStore, RepoVariableStore } from "./variable-store.ts";

const POLICY = loadFailoverPolicy();
const BASE = "https://api.example.test";

function createVariablesApi(initial: Readonly<Record<string, string>>) {
  const variables = new Map(Object.entries(initial));
  let now = new Date("2026-12-01T00:00:00Z");
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const name = String(input).split("/").at(-1) ?? "";
    if (method === "GET") {
      const value = variables.get(name);
      return value === undefined
        ? new Response(null, { status: 404 })
        : Response.json({ name, value, updated_at: now.toISOString() });
    }
    if (method === "DELETE") {
      return new Response(null, { status: variables.delete(name) ? 204 : 404 });
    }
    const body = JSON.parse(String(init?.body)) as { name: string; value: string };
    variables.set(body.name, body.value);
    return new Response(null, { status: 204 });
  };
  const config = { token: "test", apiBaseUrl: BASE, fetchImpl };
  const run = (utcNow: string, spendUsd: number, overflowSpendUsd: number) =>
    runFailoverCli(
      parseCliOptionsFromEnv({ DRY_RUN: "false", ORGANIZATION_NAME: "example", UTC_NOW: utcNow }),
      {
        variableStore: new OrgVariableStore("example", config),
        primaryMeter: {
          readPrimaryBilling: async (policy, at) => ({
            ok: true,
            summary: buildSimulatedBillingSummary(spendUsd, policy, at),
          }),
        },
        overflowMeter: {
          adapterId: "ubicloud-invoice",
          readOverflowBilling: async () => ({
            ok: true,
            configured: true,
            spendUsd: overflowSpendUsd,
            source: "ubicloud-invoice",
          }),
        },
      },
    ).then(() => {
      now = new Date(utcNow);
      return [variables.get(ACTIVE_TIER_VARIABLE), variables.get(WORKFLOWS_SWITCH_VARIABLE)];
    });
  return { variables, config, run };
}

test("the last tier turns automatic workflows off and the new month turns them on again", async () => {
  const { variables, run } = createVariablesApi({
    ...getPrimaryTier(POLICY).roleTargets,
    [ACTIVE_TIER_VARIABLE]: "tier-0-ghec",
    [WORKFLOWS_SWITCH_VARIABLE]: "false",
  });
  assert.deepEqual(await run("2026-12-10T00:00:00Z", 260, 0), ["tier-1-overflow", "false"]);
  assert.deepEqual(await run("2026-12-20T00:00:00Z", 260, 41), ["pause", "true"]);
  assert.equal(variables.get("RUNNER_ROLE_BUILD"), "ubuntu-24.04-arm");
  assert.deepEqual(await run("2026-12-20T02:00:00Z", 261, 41), ["pause", "true"]);
  assert.deepEqual(await run("2027-01-01T00:07:00Z", 0, 0), ["tier-0-ghec", "false"]);
});

test("a switch that a person turned on stays on while the tier does not leave the last stage", async () => {
  const { run } = createVariablesApi({
    ...getPrimaryTier(POLICY).roleTargets,
    [ACTIVE_TIER_VARIABLE]: "tier-0-ghec",
    [WORKFLOWS_SWITCH_VARIABLE]: "true",
  });
  assert.deepEqual(await run("2026-12-10T00:00:00Z", 260, 0), ["tier-1-overflow", "true"]);
  assert.deepEqual(await run("2027-01-01T00:07:00Z", 0, 0), ["tier-0-ghec", "true"]);
});

test("a repository deletes its own switch, so that the organization's value applies again", async () => {
  const { variables, config } = createVariablesApi({});
  const store = new RepoVariableStore("example", "app", config);
  await store.applySpilloverPatches([], "pause", "turn-on");
  assert.equal(variables.get(WORKFLOWS_SWITCH_VARIABLE), "true");
  await store.applySpilloverPatches([], "tier-1-overflow", "turn-off");
  assert.equal(variables.has(WORKFLOWS_SWITCH_VARIABLE), false);

  await store.applySpilloverPatches([], "pause", "turn-on");
  assert.deepEqual(await store.cleanupCanaryVariables("pause"), [
    WORKFLOWS_SWITCH_VARIABLE,
    ACTIVE_TIER_VARIABLE,
  ]);
  variables.set(WORKFLOWS_SWITCH_VARIABLE, "true");
  variables.set(ACTIVE_TIER_VARIABLE, "tier-1-overflow");
  assert.deepEqual(await store.cleanupCanaryVariables("pause"), [ACTIVE_TIER_VARIABLE]);
});
