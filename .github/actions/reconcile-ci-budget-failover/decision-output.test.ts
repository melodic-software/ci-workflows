import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";

import { buildSimulatedBillingSummary } from "./billing.ts";
import { parseCliOptionsFromEnv, runFailoverCli } from "./cli.ts";
import { listOrgRepositoryVisibility } from "./github-client.ts";
import { GitHubBillingMeter } from "./meters.ts";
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
    billing: { ok: true, summary: buildSimulatedBillingSummary(260, policy, UTC_NOW) },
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
      billing: { ok: false, errorCode: "http-503", errorMessage: "Service Unavailable" },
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
    const decision = evaluate(POLICY, { manualOverride: { targetTierId: "nowhere" } });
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
        billing: { ok: true, summary: buildSimulatedBillingSummary(spendUsd, POLICY, UTC_NOW) },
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
        return new Response("[]", { status: 200, headers: { link: pages.get(url) ?? "" } });
      },
    },
    "example",
  );
  assert.deepEqual(requested, [first, `${base}/two`]);
});

type InventedUsage = readonly [repositoryName: string, date: string | undefined, usd: number];

async function runWithUsage(
  utcNow: string,
  usage: readonly InventedUsage[] | undefined,
  visibility = "private",
) {
  const primaryMeter = new GitHubBillingMeter({
    token: "test",
    organization: "example",
    repositoryVisibilityByName: {},
    fetchImpl: async () =>
      usage === undefined
        ? new Response("{}", { status: 503 })
        : Response.json({
            usageItems: usage.map(([repositoryName, date, grossAmount]) => ({
              product: "Actions",
              repositoryVisibility: "private",
              repositoryName,
              grossAmount,
              ...(date === undefined ? {} : { date }),
            })),
          }),
  });
  return runFailoverCli(
    parseCliOptionsFromEnv({ UTC_NOW: utcNow, REPOSITORY_VISIBILITY: visibility }),
    { primaryMeter },
  );
}

function sectionRows(markdown: string, title: string): readonly string[] {
  const section = markdown.split(`#### ${title}\n\n`)[1]?.split("\n\n")[0] ?? "";
  return section.trimEnd().split("\n").slice(2);
}

const firstLine = (markdown: string): string | undefined => markdown.split("\n")[2];

const NORMAL_MONTH: readonly InventedUsage[] = [
  ["tools", "2026-06-09T00:00:00Z", 20],
  ["app", "2026-06-02T00:00:00Z", 40],
  ["app", "2026-06-10T00:00:00Z", 30.5],
  ["tools", "2026-06-10T00:00:00Z", 4.5],
  ["app", "2026-06-15T00:00:00Z", 10],
  ["site", "2026-06-12T00:00:00Z", 15],
];

describe("spend report in the summary", () => {
  test("a normal month lasts, with the repositories largest first and the last seven days", async () => {
    const { summaryMarkdown, budgetWarning } = await runWithUsage(
      "2026-06-15T12:00:00Z",
      NORMAL_MONTH,
    );
    assert.equal(
      firstLine(summaryMarkdown),
      "**Projected month 2026-06: 80.00% of the included $300.00; at the present pace the amount lasts the month.**",
    );
    assert.equal(budgetWarning, undefined);
    assert.deepEqual(sectionRows(summaryMarkdown, "Spend by Repository"), [
      "| `app` | $80.50 | 67.08% | $161.00 |",
      "| `tools` | $24.50 | 20.42% | $49.00 |",
      "| `site` | $15.00 | 12.50% | $30.00 |",
    ]);
    assert.deepEqual(sectionRows(summaryMarkdown, "Spend by Day"), [
      "| 2026-06-09 | $20.00 |",
      "| 2026-06-10 | $35.00 |",
      "| 2026-06-11 | no data |",
      "| 2026-06-12 | $15.00 |",
      "| 2026-06-13 | no data |",
      "| 2026-06-14 | no data |",
      "| 2026-06-15 | $10.00 |",
    ]);
  });

  test("the first day of a month says that the pace is based on few days and shows one day", async () => {
    const { summaryMarkdown, budgetWarning } = await runWithUsage("2026-07-01T06:00:00Z", [
      ["app", "2026-07-01T00:00:00Z", 6],
    ]);
    assert.equal(
      firstLine(summaryMarkdown),
      "**Projected month 2026-07: 62.00% of the included $300.00; at the present pace the amount lasts the month. The pace is based on few days (day 1 of the month).**",
    );
    assert.equal(budgetWarning, undefined);
    assert.deepEqual(sectionRows(summaryMarkdown, "Spend by Day"), ["| 2026-07-01 | $6.00 |"]);
  });

  test("the few-days caveat ends after the third day", async () => {
    const lines = await Promise.all(
      ["2026-07-03T23:00:00Z", "2026-07-04T00:00:00Z"].map(async (utcNow) =>
        firstLine((await runWithUsage(utcNow, [["app", undefined, 6]])).summaryMarkdown),
      ),
    );
    assert.deepEqual(
      lines.map((line) => line?.includes("based on few days")),
      [true, false],
    );
  });

  test("a month above the amount names the date, warns with the first line and decides as before", async () => {
    const result = await runWithUsage("2026-06-15T12:00:00Z", [
      ["app", "2026-06-14T00:00:00Z", 200],
    ]);
    const sentence =
      "Projected month 2026-06: 133.33% of the included $300.00; at the present pace the amount is used up on 2026-06-23.";
    assert.equal(firstLine(result.summaryMarkdown), `**${sentence}**`);
    assert.equal(result.budgetWarning, sentence);
    assert.equal(result.exitCode, 0);
    assert.equal(result.decision.nextTierId, getPrimaryTier(POLICY).id);
    assert.deepEqual(result.decision.alerts, []);
  });

  test("the share follows the real length of the month, so that it agrees with the date", async () => {
    const [july, february] = await Promise.all([
      runWithUsage("2026-07-15T12:00:00Z", [["app", undefined, 148]]),
      runWithUsage("2026-02-14T12:00:00Z", [["app", undefined, 145]]),
    ]);
    assert.match(july.budgetWarning ?? "", /: 101\.96% .* is used up on 2026-07-31\.$/u);
    assert.equal(february.budgetWarning, undefined);
    assert.match(firstLine(february.summaryMarkdown) ?? "", /: 96\.67% .* lasts the month\./u);
  });

  test("a spend that reached the amount is already used up", async () => {
    const { budgetWarning } = await runWithUsage("2026-06-15T12:00:00Z", [["app", undefined, 300]]);
    assert.match(budgetWarning ?? "", /: 200\.00% .*; the amount is already used up\.$/u);
  });

  test("billing data without dates has no table of the days", async () => {
    const { summaryMarkdown } = await runWithUsage("2026-06-15T12:00:00Z", [
      ["app", undefined, 12],
    ]);
    assert.equal(sectionRows(summaryMarkdown, "Spend by Repository").length, 1);
    assert.equal(summaryMarkdown.includes("Spend by Day"), false);
  });

  test("no billing data is not a statement about the amount", async () => {
    const { summaryMarkdown, budgetWarning } = await runWithUsage(
      "2026-06-15T12:00:00Z",
      undefined,
    );
    assert.equal(
      firstLine(summaryMarkdown),
      "**No billing data: it is unknown whether the included $300.00 lasts the month.**",
    );
    assert.equal(budgetWarning, undefined);
    assert.equal(/Spend by/u.test(summaryMarkdown), false);
  });

  test("a public log and the outputs name no repository", async () => {
    const publicRun = await runWithUsage("2026-06-15T12:00:00Z", NORMAL_MONTH, "public");
    assert.match(publicRun.summaryMarkdown, /only shown in a private repository/u);
    assert.equal(/`(?:app|tools|site)`|2026-06-10/u.test(publicRun.summaryMarkdown), false);
    const privateRun = await runWithUsage("2026-06-15T12:00:00Z", NORMAL_MONTH);
    assert.equal(privateRun.outputsText, publicRun.outputsText);
    assert.equal(/tools|datedSpend/u.test(privateRun.outputsText), false);
  });
});

test("a run projected above the amount shows one warning and stays green, and one below shows none", () => {
  const warnings = ["200", "100"].map((spendUsd) => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "cli.ts")],
      { encoding: "utf8", env: { SIMULATED_SPEND: spendUsd, UTC_NOW: "2026-06-15T12:00:00Z" } },
    );
    assert.equal(status, 0);
    return stderr.trimEnd();
  });
  assert.deepEqual(warnings, [
    "::warning::reconcile-ci-budget-failover: Simulated month 2026-06: 133.33%25 of the included $300.00; at the present pace the amount is used up on 2026-06-23.",
    "",
  ]);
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
