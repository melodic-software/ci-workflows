import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { type CliRunOptions, parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { getPrimaryTier, loadFailoverPolicy } from "./policy.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import {
  ACTIVE_TIER_VARIABLE,
  type RepositoryOverrideDecision,
  WORKFLOWS_SWITCH_VARIABLE,
} from "./types.ts";
import { OrgVariableStore, RepoVariableStore } from "./variable-store.ts";
import {
  type LiveWorkflowsSwitch,
  withRepositoryWorkflowsSwitch,
  withWorkflowsSwitch,
} from "./workflows-switch.ts";

const POLICY = loadFailoverPolicy();
const BASE = "https://api.example.test";

function createVariablesApi(initial: Readonly<Record<string, string>>) {
  const variables = new Map(Object.entries(initial));
  const refused = new Set<string>();
  let now = new Date("2026-12-01T00:00:00Z");
  const fetchImpl: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const name = String(input).split("/").at(-1) ?? "";
    if (method === "GET") {
      const value = variables.get(name);
      return value === undefined
        ? new Response(null, { status: 404 })
        : Response.json({
            name,
            value,
            updated_at: now.toISOString(),
            visibility: visibility.value,
          });
    }
    if (method === "DELETE") {
      return new Response(null, { status: variables.delete(name) ? 204 : 404 });
    }
    const body = JSON.parse(String(init?.body)) as { name: string; value: string };
    if (refused.has(body.name)) {
      return new Response(null, { status: 500 });
    }
    variables.set(body.name, body.value);
    return new Response(null, { status: 204 });
  };
  const config = { token: "test", apiBaseUrl: BASE, fetchImpl };
  const requeued: string[] = [];
  const visibility = { value: "private" };
  const run = (
    utcNow: string,
    spendUsd: number,
    overflowSpendUsd: number,
    options: Partial<CliRunOptions> = {},
  ) =>
    runFailoverCli(
      {
        ...parseCliOptionsFromEnv({
          DRY_RUN: "false",
          ORGANIZATION_NAME: "example",
          UTC_NOW: utcNow,
        }),
        ...options,
      },
      {
        workflowDispatcher: {
          dispatchFreshWorkflow: async ({ key }) => {
            requeued.push(key);
          },
        },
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
  return { variables, refused, visibility, requeued, config, run };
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

test("the failover never enters the last tier while a person has the switch on", async () => {
  const { run } = createVariablesApi({
    ...getPrimaryTier(POLICY).roleTargets,
    [ACTIVE_TIER_VARIABLE]: "tier-0-ghec",
    [WORKFLOWS_SWITCH_VARIABLE]: "True",
  });
  assert.deepEqual(await run("2026-12-10T00:00:00Z", 260, 0), ["tier-1-overflow", "True"]);
  assert.deepEqual(await run("2026-12-20T00:00:00Z", 260, 41), ["tier-1-overflow", "True"]);
  assert.deepEqual(await run("2027-01-01T00:07:00Z", 0, 0), ["tier-0-ghec", "True"]);
});

test("an override to the last tier is not reported as applied while a person has the switch on", () => {
  const decision = evaluateFailoverTransition({
    policy: POLICY,
    currentTierId: "tier-1-overflow",
    currentRoleValues: {},
    utcNow: new Date("2026-12-20T00:00:00Z"),
    billing: {
      ok: true,
      summary: buildSimulatedBillingSummary(260, POLICY, new Date("2026-12-20T00:00:00Z")),
    },
    manualOverride: { targetTierId: "pause" },
  });
  assert.equal(decision.overrideApplied, true);
  const held = withWorkflowsSwitch(
    POLICY,
    { activeTierId: "tier-1-overflow", workflowsDisabled: "true" },
    decision,
  );
  assert.equal(held.nextTierId, "tier-1-overflow");
  assert.equal(held.overrideApplied, false);
  assert.deepEqual(
    held.alerts.map(({ code }) => code),
    ["workflows-already-disabled"],
  );
});

const failedRunOf = (repo: string) => ({
  repo,
  workflowId: 1,
  runId: 2,
  headSha: "a".repeat(40),
  headBranch: "main",
  conclusion: "failure",
  supportsWorkflowDispatch: true,
  jobs: [{ name: "Test", conclusion: "failure", stepsCount: 0, annotations: ["spending limit"] }],
});

test("failed runs are started again in every tier except the last one", async () => {
  const requeueCandidates = [failedRunOf("example/app")];
  const { variables, requeued, run } = createVariablesApi({
    ...getPrimaryTier(POLICY).roleTargets,
    [ACTIVE_TIER_VARIABLE]: "tier-0-ghec",
    [WORKFLOWS_SWITCH_VARIABLE]: "false",
  });
  await run("2026-12-10T00:00:00Z", 260, 0, { requeueCandidates });
  assert.equal(requeued.length, 1);
  variables.set(WORKFLOWS_SWITCH_VARIABLE, "True");
  await run("2026-12-20T00:00:00Z", 260, 41, { requeueCandidates });
  assert.equal(requeued.length, 1);
  variables.set(WORKFLOWS_SWITCH_VARIABLE, "false");
  await run("2026-12-20T02:00:00Z", 260, 41, { requeueCandidates });
  assert.equal(requeued.length, 1);
});

test("a failed run of a repository with its own routing is not started again", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "failover-requeue-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const policyPath = path.join(folder, "runner-tiers.json");
  const repositoryOverrides = [
    { repository: "example/routed", strategy: "prefer-overflow", reason: "test" },
    { repository: "example/released", strategy: "inherit-org", reason: "test" },
  ];
  fs.writeFileSync(policyPath, JSON.stringify({ ...POLICY, repositoryOverrides }));
  const { requeuePlan } = await runFailoverCli({
    ...parseCliOptionsFromEnv({
      DRY_RUN: "true",
      SIMULATED_SPEND: "0",
      CURRENT_TIER_ID: "tier-0-ghec",
      UTC_NOW: "2026-12-10T00:00:00Z",
    }),
    policyPath,
    requeueCandidates: ["Example/Routed", "example/released", "example/app"].map(failedRunOf),
  });
  assert.deepEqual(
    requeuePlan.dispatches.map(({ repo }) => repo),
    ["example/released", "example/app"],
  );
});

test("a last tier without the switch is repaired, also with labels of an older version", async () => {
  const { variables, run } = createVariablesApi({
    RUNNER_ROLE_LIGHT: "old-label",
    RUNNER_ROLE_BUILD: "old-label",
    RUNNER_ROLE_AGENT: "old-label",
    [ACTIVE_TIER_VARIABLE]: "pause",
    [WORKFLOWS_SWITCH_VARIABLE]: "false",
  });
  assert.deepEqual(await run("2026-12-20T00:00:00Z", 260, 41), ["pause", "true"]);
  assert.equal(variables.get("RUNNER_ROLE_LIGHT"), "ubuntu-slim");
});

test("no role changes while the switch cannot be turned on, and the next run finishes the change", async () => {
  const { variables, refused, visibility, run } = createVariablesApi({
    RUNNER_ROLE_LIGHT: "ubicloud-standard-2",
    RUNNER_ROLE_BUILD: "ubicloud-standard-2",
    RUNNER_ROLE_AGENT: "ubicloud-standard-2",
    [ACTIVE_TIER_VARIABLE]: "tier-1-overflow",
  });
  await assert.rejects(run("2026-12-20T00:00:00Z", 260, 41), /missing organization variable/u);
  assert.equal(variables.get(ACTIVE_TIER_VARIABLE), "tier-1-overflow");

  variables.set(WORKFLOWS_SWITCH_VARIABLE, "false");
  visibility.value = "all";
  await assert.rejects(run("2026-12-20T01:00:00Z", 260, 41), /public repositories would stop too/u);
  assert.equal(variables.get(ACTIVE_TIER_VARIABLE), "tier-1-overflow");

  visibility.value = "private";
  refused.add(ACTIVE_TIER_VARIABLE);
  await assert.rejects(run("2026-12-20T01:30:00Z", 260, 41), /HTTP 500/u);
  assert.equal(variables.get(WORKFLOWS_SWITCH_VARIABLE), "false");

  refused.clear();
  refused.add(WORKFLOWS_SWITCH_VARIABLE);
  await assert.rejects(run("2026-12-20T02:00:00Z", 260, 41), /HTTP 500/u);
  assert.equal(variables.get("RUNNER_ROLE_BUILD"), "ubicloud-standard-2");

  refused.clear();
  assert.deepEqual(await run("2026-12-20T04:00:00Z", 260, 41), ["pause", "true"]);
  assert.equal(variables.get("RUNNER_ROLE_BUILD"), "ubuntu-24.04-arm");
});

test("a repository without a tier of its own gets the switch when it is paused", () => {
  const decision: RepositoryOverrideDecision = {
    repository: "example/app",
    strategy: "prefer-overflow",
    reason: "test",
    previousTierId: "pause",
    nextTierId: "pause",
    changed: false,
    failClosed: false,
    patches: [],
    appliedPatchCount: 0,
  };
  const plan = (live: LiveWorkflowsSwitch, change: Partial<RepositoryOverrideDecision> = {}) =>
    withRepositoryWorkflowsSwitch(POLICY, live, { ...decision, ...change });
  assert.equal(plan({}).workflowsSwitch, "turn-on");
  assert.equal(plan({}).changed, true);
  const paused = { activeTierId: "pause", workflowsDisabled: "true" };
  assert.equal(plan(paused).changed, false);
  assert.equal(plan(paused, { nextTierId: "tier-0-ghec" }).workflowsSwitch, "turn-off");
  const held = plan(
    { activeTierId: "tier-1-overflow", workflowsDisabled: "true" },
    { previousTierId: "tier-1-overflow" },
  );
  assert.equal(held.nextTierId, "tier-1-overflow");
  assert.equal(held.workflowsSwitch, undefined);
});

test("a repository deletes its own switch, so that the organization's value applies again", async () => {
  const { variables, config } = createVariablesApi({});
  let visibility = "public";
  const fetchImpl: typeof fetch = async (input, init) =>
    String(input).endsWith("/repos/example/app")
      ? Response.json({ visibility })
      : config.fetchImpl(input, init);
  const store = new RepoVariableStore("example", "app", { ...config, fetchImpl });
  await assert.rejects(store.applySpilloverPatches([], "pause", "turn-on"), /Only private/u);
  assert.equal(variables.size, 0);
  visibility = "private";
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
