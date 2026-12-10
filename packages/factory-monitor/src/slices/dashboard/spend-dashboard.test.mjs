import assert from "node:assert/strict";
import { test } from "node:test";

import { computeKpiRollup } from "@melodic-software/factory-core";
import {
  buildDashboardViewModel,
  renderFactoryDashboardHtml,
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
      factory: {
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
        category: /** @type {"factory"} */ ("factory"),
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
    /Factory \$1\.50 \/ Evals \$0\.50 \/ Maint \$0\.00/u,
  );

  const html = renderFactoryDashboardHtml(taintedRollup, {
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
