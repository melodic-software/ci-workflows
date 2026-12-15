import assert from "node:assert/strict";
import { test } from "node:test";

import { computeKpiRollup } from "../../shared/kpi-rollup.ts";
import {
  buildDashboardViewModel,
  renderAutomationDashboardHtml,
} from "./index.mjs";

test("dashboard sanitizes untrusted spend/waste rollups, strips secret-like credential keys, and escapes XSS in spend tables", () => {
  const observedAt = "2026-12-10T12:00:00Z";
  const baseRollup = computeKpiRollup([], { generatedAt: observedAt });
  const xss = '<script>alert("spend")</script>';

  const taintedRollup = {
    ...baseRollup,
    tokenUsage: {
      ...baseRollup.tokenUsage,
      totalInputTokens: 25_000,
      totalOutputTokens: 5_000,
      totalCacheReadTokens: 10_000,
      totalCacheCreationTokens: 3_000,
      totalCostUsd: 2.25,
    },
    spendByCategory: {
      automation: {
        costUsd: 1.5,
        runs: 2,
        inputTokens: 15_000,
        outputTokens: 3_000,
        cacheReadTokens: 6_000,
        cacheCreationTokens: 2_000,
      },
      evals: {
        costUsd: 0.5,
        runs: 1,
        inputTokens: 6_000,
        outputTokens: 1_000,
        cacheReadTokens: 2_000,
        cacheCreationTokens: 500,
      },
      maintenance: {
        costUsd: Number.NaN,
        runs: 1,
        inputTokens: 4_000,
        outputTokens: 1_000,
        cacheReadTokens: 2_000,
        cacheCreationTokens: 500,
      },
    },
    spendByLane: [
      {
        lane: `lane-${xss}`,
        category: /** @type {"automation"} */ ("automation"),
        costUsd: 1.5,
        runs: 2,
        failedRuns: 1,
        maxTurnsCount: 1,
        inputTokens: 15_000,
        outputTokens: 3_000,
        cacheReadTokens: 6_000,
        cacheCreationTokens: 2_000,
      },
    ],
    spendByCredential: {
      CLAUDE_MAIN_KEY: { costUsd: 1.5, runs: 2, handoffs: 1 },
      "sk-ant-raw-secret-key-999": { costUsd: 99, runs: 1, handoffs: 0 },
      ghp_leakedTokenValue12345: { costUsd: 50, runs: 1, handoffs: 0 },
    },
    spendByModel: {
      [`model-${xss}`]: { costUsd: 1.5, runs: 2 },
    },
    wasteSummary: {
      maxTurnsCount: 1,
      maxTurnsCostUsd: 1.5,
      fallbackHandoffCount: 1,
      fallbackCostUsd: 0.75,
      failedRunCostUsd: 1.5,
      handoffReasons: {
        [xss]: 2,
      },
    },
  };

  const vm = buildDashboardViewModel(taintedRollup, {
    generatedAt: observedAt,
  });

  assert.equal(vm.spendBreakdown.totalCacheCreationTokens, 3_000);
  assert.equal(vm.spendBreakdown.spendByCategory.maintenance.costUsd, 0);
  assert.deepEqual(Object.keys(vm.spendBreakdown.spendByCredential), [
    "CLAUDE_MAIN_KEY",
  ]);
  assert.equal(vm.wasteSummary.maxTurnsCount, 1);

  const tokenCard = vm.kpiCards.find((c) => c.id === "token-usage");
  assert.ok(tokenCard);
  assert.equal(tokenCard.tone, "warn");
  assert.match(tokenCard.detail, /CacheCreate 3\.0k/u);
  assert.match(
    tokenCard.detail,
    /Automation \$1\.50 \/ Evals \$0\.50 \/ Maint \$0\.00/u,
  );

  const html = renderAutomationDashboardHtml(taintedRollup, {
    generatedAt: observedAt,
  });
  assert.match(html, /data-section="spend-waste"/u);
  assert.match(html, /CLAUDE_MAIN_KEY/u);
  assert.equal(html.includes("sk-ant-raw-secret-key-999"), false);
  assert.equal(html.includes("ghp_leakedTokenValue12345"), false);
  assert.doesNotMatch(html, /<script>alert\("spend"\)<\/script>/u);
  assert.match(
    html,
    /&lt;script&gt;alert\(&quot;spend&quot;\)&lt;\/script&gt;/u,
  );
  assert.doesNotMatch(html, /\bNaN\b/u);
  assert.doesNotMatch(html, /\bundefined\b/u);
  assert.doesNotMatch(html, /\u2014/u);
});

test("dashboard surfaces unattended-merge demotions, main-red roll-off state, consistent KPI tones, and draft PR age isolation", () => {
  const observedAt = "2026-12-12T12:00:00Z";
  const events = [
    ...Array.from({ length: 100 }, (_, i) => ({
      kind: "pr-merge",
      repository: "acme/app",
      prNumber: i + 1,
      autonomous: true,
      laneEligible: true,
      humanAuthored: false,
      reverted: i === 0,
      recordedAt: observedAt,
    })),
    ...Array.from({ length: 50 }, (_, i) => ({
      kind: "perf-check",
      repository: "acme/app",
      runId: 5000 + i,
      workflow: "pr-require-checks",
      durationMs: i === 0 ? 420_000 : 60_000,
      recordedAt: observedAt,
    })),
    {
      kind: "lane-outcome",
      repository: "acme/app",
      lane: "work-resolve",
      stage: "agent-leg",
      outcome: "failure",
      failureClass: "max-turns",
      runId: 9001,
      costUsd: 2.0,
      usage: { input: 1000, output: 200, cacheRead: 0, cacheCreation: 0 },
      recordedAt: observedAt,
    },
  ];
  const repoSnapshots = [
    {
      owner: "acme",
      repo: "app",
      observedAt,
      openReadyIssues: 0,
      activeWipSlots: 1,
      maxConcurrent: 4,
      unattendedMergeDemotions: [
        {
          number: 404,
          signal: "revert",
          sha: "0123456789ab",
          title: "Restore unattended merging",
          url: "https://github.com/acme/app/issues/404",
        },
      ],
      prTimestamps: [{ number: 11, createdAt: "2026-12-05T12:00:00Z" }],
      prs: [
        {
          number: 11,
          headSha: "a".repeat(40),
          baseRef: "main",
          state: /** @type {"OPEN"} */ ("OPEN"),
          isDraft: true,
          mergeable: /** @type {"MERGEABLE"} */ ("MERGEABLE"),
          reviewDecision: /** @type {"APPROVED"} */ ("APPROVED"),
          checks: [],
          unresolvedThreads: [],
          hadPreviousPassingCi: false,
          ownerGatePending: false,
        },
      ],
    },
  ];
  const mainRedByRepo = [
    {
      repository: "acme/app",
      durationMs: 3_600_000,
      currentlyRed: false,
      rollsOffAt: "2026-12-18T12:00:00.000Z",
      nextRollOffAt: "2026-12-18T12:00:00.000Z",
      intervals: [
        {
          startAt: "2026-12-11T11:00:00.000Z",
          endAt: "2026-12-11T12:00:00.000Z",
          durationMs: 3_600_000,
        },
      ],
    },
  ];

  const rollup = computeKpiRollup(events, { generatedAt: observedAt });
  const vm = buildDashboardViewModel(
    {
      status: {
        schemaVersion: 1,
        observedAt,
        summary: {
          repoCount: 1,
          totalPrs: 1,
          readyPrs: 0,
          waitingPrs: 0,
          blockedPrs: 1,
          ciRegressions: 0,
          ownerGatePendingPrs: 0,
        },
        repositories: [
          {
            repository: "acme/app",
            observedAt,
            prCount: 1,
            readyCount: 0,
            waitingCount: 0,
            blockedCount: 1,
            frontierPr: 11,
            ciRegressions: [],
            ownerGatePendingPrs: [],
            openReadyIssues: 0,
            activeWipSlots: 1,
            maxConcurrent: 4,
            unattendedMergeDemotions:
              repoSnapshots[0]?.unattendedMergeDemotions ?? [],
            verdicts: [],
          },
        ],
      },
      bottlenecks: {
        schemaVersion: 1,
        observedAt,
        kpiRollup: rollup,
        bottlenecks: [],
        mainRedDurationMs: 3_600_000,
        mainRedByRepo,
      },
      mainRedDurationMs: 3_600_000,
      mainRedByRepo,
    },
    { generatedAt: observedAt },
  );

  const autoCard = vm.kpiCards.find((c) => c.id === "autonomous-merge");
  assert.equal(
    autoCard?.tone,
    "warn",
    "1% revert rate with 100% autonomous share should warn, not turn danger red",
  );
  const perfCard = vm.kpiCards.find((c) => c.id === "perf-budget");
  assert.equal(
    perfCard?.ratio,
    0.02,
    "perf-budget meter ratio must represent breach rate (1/50 = 0.02), not inverted pass rate",
  );
  const demotionCheck = vm.validationChecks.find(
    (c) => c.id === "unattended-merge",
  );
  assert.equal(demotionCheck?.status, "warn");
  assert.match(demotionCheck?.detail ?? "", /#404/u);

  const mqDod = vm.dodScorecard.items.find(
    (i) => i.id === "merge-queue-health",
  );
  assert.match(mqDod?.detail ?? "", /all currently green; rolling off/u);

  const html = renderAutomationDashboardHtml(vm.snapshot, {
    generatedAt: observedAt,
  });
  assert.match(html, /demoted \(#404\)/u);
  assert.match(html, /Repos: acme\/app \(1, \$2\.00\)/u);
  assert.match(html, /All \$2\.00 from max-turns failures/u);
  assert.match(html, /Span volume by lifecycle stage/u);
});
