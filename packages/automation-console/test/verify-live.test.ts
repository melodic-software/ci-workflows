import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_MAX_LATENCY_MS,
  DEFAULT_VERIFY_URL,
  formatVerifySummary,
  parseVerifyArgs,
  validateBottlenecksJson,
  validateHtmlEndpoint,
  validateStateJson,
  verifyLiveMonitor,
} from "../scripts/verify-live.ts";

const CLEAN_HTML =
  '<!doctype html><html lang="en"><body><section data-section="dod-scorecard"><span class="pill">Pending: 0</span></section><section data-section="spend-waste"></section></body></html>';

const SAMPLE_SPEND_FIELDS = {
  tokenUsage: {
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalCacheReadTokens: 500,
    totalCacheCreationTokens: 150,
    peakLegTokens: 1200,
    peakRunTokens: 1200,
    totalCostUsd: 0.05,
  },
  spendByCategory: {
    automation: {
      costUsd: 0.05,
      runs: 1,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheCreationTokens: 150,
    },
    evals: {
      costUsd: 0,
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
    maintenance: {
      costUsd: 0,
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  },
  spendByLane: [],
  spendByCredential: {},
  spendByModel: {},
  wasteSummary: {
    maxTurnsCount: 0,
    maxTurnsCostUsd: 0,
    fallbackHandoffCount: 0,
    fallbackCostUsd: 0,
    failedRunCostUsd: 0,
    handoffReasons: {},
  },
};

const VALID_STATE = JSON.stringify({
  schemaVersion: 1,
  observedAt: "2026-12-09T12:00:00Z",
  stages: [{ id: "intake" }],
  kpiCards: [{ id: "e2e-lead-time" }],
  dodScorecard: {
    programRef: "control-hub#39",
    totalCount: 6,
    passedCount: 6,
    failedCount: 0,
    pendingCount: 0,
    overallStatus: "pass",
    items: [],
  },
  spendBreakdown: {
    totalCostUsd: 0.05,
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalCacheReadTokens: 500,
    totalCacheCreationTokens: 150,
    spendByCategory: SAMPLE_SPEND_FIELDS.spendByCategory,
    spendByLane: [],
    spendByCredential: {},
    spendByModel: {},
  },
  wasteSummary: SAMPLE_SPEND_FIELDS.wasteSummary,
  snapshot: {
    status: { schemaVersion: 1, summary: { repoCount: 1 }, repositories: [] },
    bottlenecks: {
      schemaVersion: 1,
      kpiRollup: SAMPLE_SPEND_FIELDS,
      bottlenecks: [],
    },
    mainRedDurationMs: 0,
    mainRedByRepo: [],
  },
});

const VALID_BOTTLENECKS = JSON.stringify({
  schemaVersion: 1,
  observedAt: "2026-12-09T12:00:00Z",
  kpiRollup: {
    e2eLeadTime: { count: 1 },
    mergeQueue: { enqueuedCount: 1 },
    autonomousMerge: {
      totalMerges: 1,
      laneEligibleAutonomousMergeShare: 1,
    },
    perfBudget: { checksCount: 1, budgetBreaches: 0 },
    ...SAMPLE_SPEND_FIELDS,
  },
  spendBreakdown: {
    totalCostUsd: 0.05,
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalCacheReadTokens: 500,
    totalCacheCreationTokens: 150,
    spendByCategory: SAMPLE_SPEND_FIELDS.spendByCategory,
    spendByLane: [],
    spendByCredential: {},
    spendByModel: {},
  },
  wasteSummary: SAMPLE_SPEND_FIELDS.wasteSummary,
  bottlenecks: [],
  mainRedDurationMs: 0,
  mainRedByRepo: [],
});

test("parseVerifyArgs parses defaults, flags, and rejects invalid URLs or latency budgets", () => {
  const defaults = parseVerifyArgs([]);
  assert.equal(defaults.url, DEFAULT_VERIFY_URL);
  assert.equal(defaults.maxLatencyMs, DEFAULT_MAX_LATENCY_MS);
  assert.equal(defaults.json, false);

  const custom = parseVerifyArgs([
    "--url",
    "http://127.0.0.1:9999/ignored-path",
    "--max-latency-ms=1200",
    "--json",
  ]);
  assert.equal(custom.url, "http://127.0.0.1:9999");
  assert.equal(custom.maxLatencyMs, 1200);
  assert.equal(custom.json, true);

  assert.throws(() => parseVerifyArgs(["--url", "not-a-url"]), RangeError);
  assert.throws(
    () => parseVerifyArgs(["--url", "ftp://127.0.0.1"]),
    RangeError,
  );
  assert.throws(() => parseVerifyArgs(["--max-latency-ms", "0"]), RangeError);
  assert.throws(() => parseVerifyArgs(["--unknown"]), RangeError);
});

test("validateHtmlEndpoint enforces HTTP 200, bounded latency, Pending: 0, and zero NaN/undefined/em-dash", () => {
  const ok = validateHtmlEndpoint("/", {
    status: 200,
    body: CLEAN_HTML,
    latencyMs: 42,
    maxLatencyMs: 1000,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, []);

  const bad = validateHtmlEndpoint("/", {
    status: 503,
    body: '<!doctype html><section data-section="dod-scorecard">Pending: 2 NaN undefined \u2014</section>',
    latencyMs: 1500,
    maxLatencyMs: 1000,
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("HTTP 200")));
  assert.ok(bad.errors.some((e) => e.includes("latency")));
  assert.ok(bad.errors.some((e) => e.includes("Pending: 0")));
  assert.ok(bad.errors.some((e) => e.includes("NaN")));
  assert.ok(bad.errors.some((e) => e.includes("undefined")));
  assert.ok(bad.errors.some((e) => e.includes("em-dash")));
  assert.ok(bad.errors.some((e) => e.includes("spend-waste")));
});

test("validateStateJson and validateBottlenecksJson enforce schema contracts and pendingCount === 0", () => {
  assert.equal(
    validateStateJson({
      status: 200,
      body: VALID_STATE,
      latencyMs: 15,
      maxLatencyMs: 1000,
    }).ok,
    true,
  );

  const pendingState = validateStateJson({
    status: 200,
    body: JSON.stringify({
      ...(JSON.parse(VALID_STATE) as Record<string, unknown>),
      dodScorecard: { totalCount: 6, pendingCount: 1 },
    }),
    latencyMs: 15,
    maxLatencyMs: 1000,
  });
  assert.equal(pendingState.ok, false);
  assert.ok(
    pendingState.errors.some((e) => e.includes("dodScorecard.pendingCount 0")),
  );

  const invalidJson = validateStateJson({
    status: 200,
    body: "{not-json",
    latencyMs: 15,
    maxLatencyMs: 1000,
  });
  assert.equal(invalidJson.ok, false);
  assert.ok(invalidJson.errors.some((e) => e.includes("invalid JSON")));

  for (const nonObjectBody of ["null", "[]", "42"]) {
    const stateNonObj = validateStateJson({
      status: 200,
      body: nonObjectBody,
      latencyMs: 15,
      maxLatencyMs: 1000,
    });
    assert.equal(stateNonObj.ok, false);
    assert.ok(
      stateNonObj.errors.some((e) =>
        e.includes("root payload must be a JSON object"),
      ),
    );

    const bottlenecksNonObj = validateBottlenecksJson({
      status: 200,
      body: nonObjectBody,
      latencyMs: 15,
      maxLatencyMs: 1000,
    });
    assert.equal(bottlenecksNonObj.ok, false);
    assert.ok(
      bottlenecksNonObj.errors.some((e) =>
        e.includes("root payload must be a JSON object"),
      ),
    );
  }

  assert.equal(
    validateBottlenecksJson({
      status: 200,
      body: VALID_BOTTLENECKS,
      latencyMs: 20,
      maxLatencyMs: 1000,
    }).ok,
    true,
  );

  const badBottlenecks = validateBottlenecksJson({
    status: 200,
    body: JSON.stringify({
      schemaVersion: 1,
      observedAt: "2026-12-09T12:00:00Z",
      kpiRollup: {
        e2eLeadTime: {},
        mergeQueue: {},
        autonomousMerge: {},
        perfBudget: {},
      },
      bottlenecks: [],
    }),
    latencyMs: 20,
    maxLatencyMs: 1000,
  });
  assert.equal(badBottlenecks.ok, false);
  assert.ok(badBottlenecks.errors.some((e) => e.includes("mainRedByRepo")));
  assert.ok(
    badBottlenecks.errors.some((e) =>
      e.includes("laneEligibleAutonomousMergeShare"),
    ),
  );
  assert.ok(badBottlenecks.errors.some((e) => e.includes("spendByCategory")));
  assert.ok(badBottlenecks.errors.some((e) => e.includes("wasteSummary")));
});

test("verifyLiveMonitor probes all 4 routes with injected fetchImpl and formats PASS/FAIL summary", async () => {
  const requested: string[] = [];
  let clock = 1000;
  const passReport = await verifyLiveMonitor({
    url: "http://127.0.0.1:8775",
    maxLatencyMs: 500,
    nowMs: () => {
      clock += 25;
      return clock;
    },
    fetchImpl: async (target) => {
      const u = new URL(String(target));
      requested.push(u.pathname);
      if (u.pathname === "/api/state") {
        return new Response(VALID_STATE, { status: 200 });
      }
      if (u.pathname === "/api/bottlenecks") {
        return new Response(VALID_BOTTLENECKS, { status: 200 });
      }
      return new Response(CLEAN_HTML, { status: 200 });
    },
  });

  assert.deepEqual(requested, [
    "/",
    "/trends.html",
    "/api/state",
    "/api/bottlenecks",
  ]);
  assert.equal(passReport.ok, true);
  assert.equal(passReport.summary.passed, 4);
  assert.equal(passReport.summary.failed, 0);

  const textSummary = formatVerifySummary(passReport);
  assert.match(textSummary, /Live Verification: PASS \(4\/4 checks\)/u);
  assert.match(textSummary, /\[PASS\] \/api\/bottlenecks/u);
  assert.doesNotMatch(textSummary, /\u2014/u);

  const failReport = await verifyLiveMonitor({
    url: "http://127.0.0.1:8775",
    maxLatencyMs: 500,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(failReport.ok, false);
  assert.equal(failReport.summary.failed, 4);
  const failSummary = formatVerifySummary(failReport);
  assert.match(failSummary, /Live Verification: FAIL \(0\/4 checks\)/u);
  assert.match(failSummary, /ECONNREFUSED/u);
});
