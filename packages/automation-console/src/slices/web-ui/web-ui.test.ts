import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { analyzeBottlenecks } from "../bottlenecks/index.ts";
import { computeFleetStatus } from "../status/index.ts";
import { queryTraces } from "../trace/index.ts";
import {
  assertLoopbackHost,
  escapeHtml,
  renderDashboardHtml,
  startDashboardServer,
} from "./index.ts";

const SHA = "d".repeat(40);

test("web-ui enforces loopback 127.0.0.1 / ::1 binding, strict CSP, external /app.js without inline scripts, read-only methods, and XSS escaping", async () => {
  assert.doesNotThrow(() => assertLoopbackHost("127.0.0.1"));
  assert.doesNotThrow(() => assertLoopbackHost("::1"));
  assert.throws(() => assertLoopbackHost("0.0.0.0"), RangeError);
  assert.throws(() => assertLoopbackHost("::"), RangeError);
  assert.throws(() => assertLoopbackHost("localhost"), RangeError);
  assert.throws(() => assertLoopbackHost("127.0.0.2"), RangeError);

  assert.equal(
    escapeHtml("<script>alert(\"xss\")</script> & 'quote'"),
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;quote&#39;",
  );

  const status = computeFleetStatus([
    {
      owner: "org",
      repo: '<img src=x onerror="alert(1)">',
      observedAt: "2026-12-03T12:00:00Z",
      prs: [
        {
          number: 5,
          headSha: SHA,
          baseRef: "main",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          reviewDecision: "APPROVED",
          checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
          unresolvedThreads: [],
          hadPreviousPassingCi: false,
          ownerGatePending: false,
        },
      ],
    },
  ]);
  const bottlenecks = analyzeBottlenecks({
    observedAt: "2026-12-03T12:00:00Z",
  });
  const traces = queryTraces([], { observedAt: "2026-12-03T12:00:00Z" });

  const html = renderDashboardHtml({ status, bottlenecks, traces });
  assert.doesNotMatch(html, /<img src=x/u);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/u);

  const server = await startDashboardServer({
    getSnapshot: () => ({ status, bottlenecks, traces }),
  });
  try {
    assert.equal(server.host, "127.0.0.1");
    const res = await fetch(`${server.url}/`);
    assert.equal(res.status, 200);
    assert.match(
      res.headers.get("content-security-policy") ?? "",
      /default-src 'none'; script-src 'self'/u,
    );
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    const body = await res.text();
    assert.doesNotMatch(body, /<img src=x/u);
    assert.match(body, /<script src="\/app\.js" defer><\/script>/u);
    const scriptTags = body.match(/<script\b[^>]*>[\s\S]*?<\/script>/giu) ?? [];
    assert.deepEqual(scriptTags, ['<script src="/app.js" defer></script>']);
    assert.doesNotMatch(body, /\bNaN\b/u);
    assert.doesNotMatch(body, /\bundefined\b/u);
    assert.doesNotMatch(body, /\u2014/u);
    assert.match(body, /data-stage="intake"/u);
    assert.match(body, /data-stage="sweep"/u);
    assert.match(body, /data-kpi="rate-limit-headroom"/u);

    const appJsRes = await fetch(`${server.url}/app.js`);
    assert.equal(appJsRes.status, 200);
    assert.equal(
      appJsRes.headers.get("content-type"),
      "application/javascript; charset=utf-8",
    );
    const appJs = await appJsRes.text();
    assert.match(appJs, /EventSource\('\/api\/events'\)/u);
    assert.doesNotMatch(appJs, /\bNaN\b/u);
    assert.doesNotMatch(appJs, /\bundefined\b/u);
    assert.doesNotMatch(appJs, /\u2014/u);

    const api = await fetch(`${server.url}/api/status`);
    assert.equal(api.status, 200);
    const json = (await api.json()) as { readonly schemaVersion: number };
    assert.equal(json.schemaVersion, 1);

    const postRes = await fetch(`${server.url}/api/status`, { method: "POST" });
    assert.equal(postRes.status, 405);

    const parsedUrl = new URL(server.url);
    const rebindStatus = await new Promise<number | undefined>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: Number(parsedUrl.port),
            path: "/api/status",
            method: "GET",
            headers: { Host: `attacker.example:${parsedUrl.port}` },
          },
          (incoming) => {
            incoming.resume();
            resolve(incoming.statusCode);
          },
        );
        req.on("error", reject);
        req.end();
      },
    );
    assert.equal(rebindStatus, 421);
  } finally {
    await server.close();
  }
});

test("web-ui serves live updates across /, /trends.html, /api/state, and /healthz", async () => {
  let currentPrCount = 1;
  let observedAt = "2026-12-05T15:00:00Z";
  const buildLiveSnap = () => {
    const prs = Array.from({ length: currentPrCount }, (_, idx) => ({
      number: 10 + idx,
      headSha: SHA,
      baseRef: "main",
      state: "OPEN" as const,
      isDraft: false,
      mergeable: "MERGEABLE" as const,
      reviewDecision: "APPROVED" as const,
      checks: [
        {
          name: "CI Status",
          kind: "check" as const,
          state: "SUCCESS" as const,
        },
      ],
      unresolvedThreads: [],
      hadPreviousPassingCi: false,
      ownerGatePending: false,
    }));
    const status = computeFleetStatus(
      [
        {
          owner: "acme",
          repo: "web",
          observedAt,
          openReadyIssues: 4,
          activeWipSlots: prs.length,
          maxConcurrent: 5,
          prs,
        },
      ],
      { observedAt },
    );
    return {
      status,
      bottlenecks: analyzeBottlenecks({ observedAt }),
      traces: queryTraces([], { observedAt }),
      budget: {
        requestsSent: 10,
        notModifiedHits: 6,
        remaining: 4800,
        limit: 5000,
        resetAtIso: "2026-12-05T16:00:00Z",
        peakUtilizationRatio: 0.04,
      },
      repoConventions: [
        {
          repository: "acme/web",
          hasAutomationConfig: true,
          configValid: true,
          configError: null,
          enabledStages: ["intake", "work", "code-review"],
          disabledStages: ["merge"],
          conwipEnabled: true,
          conwipLowWater: 2,
          conwipHighWater: 5,
          defaultAdapter: "claude",
          configuredReviewers: ["code-review:claude"],
          executionMode: "parallel",
          runnerDefault: "ubuntu-24.04",
        },
      ],
      collector: {
        discoveryMode: "org" as const,
        org: "acme",
        pollIntervalMs: 30_000,
        tokenSource: "env",
        cycleCount: currentPrCount,
        errors: [],
      },
    };
  };

  const server = await startDashboardServer({
    getSnapshot: buildLiveSnap,
    renderOptions: { refreshIntervalSec: 30 },
  });
  try {
    const aliasRes = await fetch(`${server.url}/trends.html`);
    assert.equal(aliasRes.status, 200);
    assert.equal(aliasRes.headers.get("cache-control"), "no-store");
    const aliasHtml = await aliasRes.text();
    assert.doesNotMatch(aliasHtml, /http-equiv="refresh"/u);
    assert.match(aliasHtml, /acme\/web/u);
    assert.match(aliasHtml, /code-review:claude/u);
    assert.equal(aliasHtml.includes("/trends.html"), false);

    interface LiveStatePayload {
      readonly schemaVersion: number;
      readonly observedAt: string;
      readonly snapshot: {
        readonly status: { readonly summary: { readonly totalPrs: number } };
      };
      readonly kpiCards: readonly { readonly id: string }[];
      readonly repoConventions: readonly unknown[];
      readonly validationChecks: readonly { readonly id: string }[];
    }

    const stateRes1 = await fetch(`${server.url}/api/state`);
    assert.equal(stateRes1.status, 200);
    assert.equal(
      stateRes1.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.equal(stateRes1.headers.get("cache-control"), "no-store");
    const state1 = (await stateRes1.json()) as LiveStatePayload;
    assert.equal(state1.schemaVersion, 1);
    assert.equal(state1.observedAt, "2026-12-05T15:00:00Z");
    assert.equal(state1.snapshot.status.summary.totalPrs, 1);
    const kpiIds = new Set(state1.kpiCards.map((c) => c.id));
    for (const id of [
      "open-prs-blockers",
      "rate-limit-headroom",
      "wip-conwip",
      "e2e-lead-time",
    ]) {
      assert.ok(kpiIds.has(id), `missing KPI card ${id} in /api/state`);
    }
    assert.equal(state1.repoConventions.length, 1);
    const checkIds = new Set(state1.validationChecks.map((c) => c.id));
    for (const id of [
      "auth-token",
      "repo-discovery",
      "rate-limit",
      "collector-health",
      "config-conventions",
      "pr-age",
    ]) {
      assert.ok(checkIds.has(id), `missing validation check ${id}`);
    }

    const healthRes = await fetch(`${server.url}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("cache-control"), "no-store");
    const health = (await healthRes.json()) as {
      readonly ok: boolean;
      readonly repoCount: number;
      readonly collector: { readonly org?: string };
    };
    assert.equal(health.ok, true);
    assert.equal(health.repoCount, 1);
    assert.equal(health.collector.org, "acme");

    currentPrCount = 3;
    observedAt = "2026-12-05T15:01:00Z";

    const stateRes2 = await fetch(`${server.url}/api/state`);
    const state2 = (await stateRes2.json()) as LiveStatePayload;
    assert.equal(state2.observedAt, "2026-12-05T15:01:00Z");
    assert.equal(state2.snapshot.status.summary.totalPrs, 3);

    const rootRes2 = await fetch(`${server.url}/`);
    const rootHtml2 = await rootRes2.text();
    assert.match(rootHtml2, /2026-12-05T15:01:00Z/u);
    assert.match(rootHtml2, /3 PRs/u);
  } finally {
    await server.close();
  }
});

test("web-ui renders Initializing cycle #1... and /healthz reports initializing: true while cycleCount === 0", async () => {
  const observedAt = "2026-12-05T16:00:00Z";
  const server = await startDashboardServer({
    getSnapshot: () => ({
      status: computeFleetStatus([], { observedAt }),
      bottlenecks: analyzeBottlenecks({ observedAt }),
      traces: queryTraces([], { observedAt }),
      collector: {
        discoveryMode: "org",
        org: "acme",
        pollIntervalMs: 60_000,
        tokenSource: "gh-token-exec",
        cycleCount: 0,
        errors: [],
      },
    }),
    renderOptions: { refreshIntervalSec: 60 },
  });
  try {
    const healthRes = await fetch(`${server.url}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      readonly ok: boolean;
      readonly initializing: boolean;
      readonly cycleCount: number;
    };
    assert.equal(health.ok, true);
    assert.equal(health.initializing, true);
    assert.equal(health.cycleCount, 0);

    const htmlRes = await fetch(`${server.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Initializing cycle #1\.\.\./u);
    assert.doesNotMatch(html, /\u2014/u);
  } finally {
    await server.close();
  }
});

test("web-ui exposes dodScorecard on /api/state and renders DoD scorecard + micro perf offenders on / and /trends.html", async () => {
  const observedAt = "2026-12-06T14:00:00Z";
  const status = computeFleetStatus(
    [
      {
        owner: "acme",
        repo: "core",
        observedAt,
        openReadyIssues: 0,
        activeWipSlots: 0,
        maxConcurrent: 4,
        prs: [],
      },
    ],
    { observedAt },
  );
  const bottlenecks = analyzeBottlenecks({
    observedAt,
    events: [
      { kind: "e2e-lead-time", leadTimeMs: 1_500_000 },
      { kind: "pr-ci-hold", held: false, holdCount: 0, recheckCount: 0 },
      { kind: "merge-queue", evicted: false, residencyMs: 90_000 },
      { kind: "pr-merge", autonomous: true, reverted: false },
      {
        kind: "perf-check",
        repository: "acme/core",
        job: "slow-e2e-matrix",
        durationMs: 440_000,
        url: "https://github.com/acme/core/actions/runs/7771",
      },
    ],
  });
  const prPipelineTraces = queryTraces(
    [
      {
        kind: "lane-outcome",
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
        lane: "pull-request-review",
        stage: "pr-pipeline",
        outcome: "success",
        durationMs: 25_000,
        recordedAt: observedAt,
      },
    ],
    { observedAt },
  );
  const server = await startDashboardServer({
    getSnapshot: () => ({
      status,
      bottlenecks,
      traces: prPipelineTraces,
      mainRedDurationMs: 180_000,
      budget: {
        requestsSent: 20,
        notModifiedHits: 15,
        remaining: 4500,
        limit: 5000,
        resetAtIso: "2026-12-06T15:00:00Z",
        peakUtilizationRatio: 0.1,
      },
    }),
  });
  try {
    const stateRes = await fetch(`${server.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      readonly dodScorecard: {
        readonly totalCount: number;
        readonly overallStatus: string;
      };
      readonly snapshot: {
        readonly bottlenecks: {
          readonly bottlenecks: readonly {
            readonly id: string;
            readonly topOffenders?: readonly { readonly job: string }[];
          }[];
        };
      };
    };
    assert.equal(state.dodScorecard.totalCount, 6);
    assert.equal(state.dodScorecard.overallStatus, "pass");
    const perfFinding = state.snapshot.bottlenecks.bottlenecks.find(
      (b) => b.id === "kpi-perf-budget",
    );
    assert.equal(perfFinding?.topOffenders?.[0]?.job, "slow-e2e-matrix");

    for (const route of ["/", "/trends.html"]) {
      const res = await fetch(`${server.url}${route}`);
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.match(body, /data-section="dod-scorecard"/u);
      assert.match(body, /data-section="perf-offenders"/u);
      assert.match(body, /slow-e2e-matrix/u);
      assert.match(
        body,
        /https:\/\/github\.com\/acme\/core\/actions\/runs\/7771/u,
      );
      assert.doesNotMatch(body, /\u2014/u);
    }
  } finally {
    await server.close();
  }
});

test("web-ui exposes per-repo mainRedByRepo and runnerQueueWait on /api/state, /api/bottlenecks, and HTML scorecard", async () => {
  const observedAt = "2026-12-09T12:00:00Z";
  const mainRedByRepo = [
    {
      repository: "acme/core",
      durationMs: 1_200_000,
      intervals: [
        {
          startAt: "2026-12-08T10:00:00.000Z",
          endAt: "2026-12-08T10:20:00.000Z",
          durationMs: 1_200_000,
        },
      ],
    },
  ];
  const bottlenecks = analyzeBottlenecks({
    observedAt,
    mainRedDurationMs: 1_200_000,
    mainRedByRepo,
    events: [
      { kind: "merge-queue", evicted: false, residencyMs: 60_000 },
      {
        kind: "runner-queue-wait",
        repository: "acme/core",
        runId: 3001,
        workflow: "pr-require-checks",
        queueWaitMs: 360_000,
      },
      {
        kind: "runner-queue-wait",
        repository: "acme/core",
        runId: 3002,
        workflow: "pr-require-checks",
        queueWaitMs: 420_000,
      },
    ],
  });
  const server = await startDashboardServer({
    getSnapshot: () => ({
      status: computeFleetStatus([], { observedAt }),
      bottlenecks,
      traces: queryTraces([], { observedAt }),
      mainRedDurationMs: 1_200_000,
      mainRedByRepo,
    }),
  });
  try {
    const stateRes = await fetch(`${server.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      readonly snapshot: {
        readonly mainRedDurationMs: number | null;
        readonly mainRedByRepo: readonly { readonly repository: string }[];
      };
      readonly dodScorecard: {
        readonly items: readonly {
          readonly id: string;
          readonly status: string;
          readonly detail: string;
        }[];
      };
    };
    assert.equal(state.snapshot.mainRedDurationMs, 1_200_000);
    assert.equal(state.snapshot.mainRedByRepo.length, 1);
    assert.equal(state.snapshot.mainRedByRepo[0]?.repository, "acme/core");
    const mqCard = state.dodScorecard.items.find(
      (i) => i.id === "merge-queue-health",
    );
    assert.equal(mqCard?.status, "fail");
    assert.match(mqCard?.detail ?? "", /acme\/core 20\.0m \(1\)/u);

    const bRes = await fetch(`${server.url}/api/bottlenecks`);
    assert.equal(bRes.status, 200);
    const bJson = (await bRes.json()) as {
      readonly mainRedDurationMs: number | null;
      readonly mainRedByRepo: readonly { readonly repository: string }[];
      readonly runnerQueueWait: {
        readonly sustained: boolean;
        readonly breachCount: number;
      };
    };
    assert.equal(bJson.mainRedDurationMs, 1_200_000);
    assert.equal(bJson.mainRedByRepo.length, 1);
    assert.equal(bJson.mainRedByRepo[0]?.repository, "acme/core");
    assert.equal(bJson.runnerQueueWait.sustained, true);
    assert.equal(bJson.runnerQueueWait.breachCount, 2);

    const htmlRes = await fetch(`${server.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /acme\/core 20\.0m \(1\)/u);
    assert.match(html, /Sustained runner queue wait/u);
    assert.doesNotMatch(html, /\bNaN\b/u);
    assert.doesNotMatch(html, /\bundefined\b/u);
    assert.doesNotMatch(html, /\u2014/u);
  } finally {
    await server.close();
  }
});

test("web-ui exposes spendBreakdown, wasteSummary, CacheCreate, and Quota/Spend/Waste HTML section with zero secret leakage", async () => {
  const observedAt = "2026-12-10T12:00:00Z";
  const bottlenecks = analyzeBottlenecks({
    observedAt,
    events: [
      {
        kind: "lane-outcome",
        lane: "work-implementation",
        stage: "work",
        outcome: "failure",
        failureClass: "max-turns",
        handoff: true,
        handoffReason: "quota-exhausted",
        credential: "CLAUDE_PRIMARY_OAUTH",
        models: ["claude-opus-4-6"],
        runId: 5001,
        costUsd: 1.75,
        usage: {
          input: 18_000,
          output: 4_000,
          cacheRead: 9_000,
          cacheCreation: 2_500,
        },
      },
      {
        kind: "lane-outcome",
        lane: "pr-run-plugin-evals",
        stage: "evals",
        outcome: "success",
        credential: "CLAUDE_EVAL_KEY",
        models: ["claude-sonnet-4-6"],
        runId: 5002,
        costUsd: 0.65,
        usage: {
          input: 8_000,
          output: 2_000,
          cacheRead: 3_000,
          cacheCreation: 1_200,
        },
      },
      {
        kind: "lane-outcome",
        lane: "upstream-apply-changelog",
        stage: "maintenance",
        spendCategory: "maintenance",
        outcome: "success",
        credential: "sk-ant-should-never-appear-in-output",
        models: ["claude-sonnet-4-6"],
        runId: 5003,
        costUsd: 0.25,
        usage: {
          input: 4_000,
          output: 1_000,
          cacheRead: 1_000,
          cacheCreation: 300,
        },
      },
    ],
  });
  const server = await startDashboardServer({
    getSnapshot: () => ({
      status: computeFleetStatus([], { observedAt }),
      bottlenecks,
      traces: queryTraces([], { observedAt }),
    }),
  });
  try {
    interface SpendState {
      readonly snapshot: {
        readonly bottlenecks: {
          readonly kpiRollup: {
            readonly tokenUsage: { readonly totalCacheCreationTokens: number };
          };
        };
      };
      readonly spendBreakdown: {
        readonly totalCacheCreationTokens: number;
        readonly spendByCategory: {
          readonly automation: { readonly costUsd: number };
          readonly evals: { readonly costUsd: number };
          readonly maintenance: { readonly costUsd: number };
        };
        readonly spendByLane: readonly unknown[];
        readonly spendByCredential: Readonly<
          Record<string, { readonly costUsd: number }>
        >;
        readonly spendByModel: Readonly<
          Record<string, { readonly costUsd: number }>
        >;
      };
      readonly wasteSummary: {
        readonly maxTurnsCount: number;
        readonly fallbackHandoffCount: number;
      };
    }

    const stateRes = await fetch(`${server.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as SpendState;
    assert.equal(
      state.snapshot.bottlenecks.kpiRollup.tokenUsage.totalCacheCreationTokens,
      4_000,
    );
    assert.equal(state.spendBreakdown.totalCacheCreationTokens, 4_000);
    assert.equal(state.spendBreakdown.spendByCategory.automation.costUsd, 1.75);
    assert.equal(state.spendBreakdown.spendByCategory.evals.costUsd, 0.65);
    assert.equal(
      state.spendBreakdown.spendByCategory.maintenance.costUsd,
      0.25,
    );
    assert.equal(state.spendBreakdown.spendByLane.length, 3);
    assert.equal(
      state.spendBreakdown.spendByCredential.CLAUDE_PRIMARY_OAUTH?.costUsd,
      1.75,
    );
    assert.equal(
      state.spendBreakdown.spendByModel["claude-opus-4-6"]?.costUsd,
      1.75,
    );
    assert.equal(state.wasteSummary.maxTurnsCount, 1);
    assert.equal(state.wasteSummary.fallbackHandoffCount, 1);
    assert.equal(
      JSON.stringify(state).includes("sk-ant-should-never-appear"),
      false,
    );

    const bRes = await fetch(`${server.url}/api/bottlenecks`);
    assert.equal(bRes.status, 200);
    const bJson = (await bRes.json()) as {
      readonly kpiRollup: {
        readonly tokenUsage: { readonly totalCacheCreationTokens: number };
      };
      readonly spendBreakdown: {
        readonly spendByCategory: {
          readonly evals: { readonly costUsd: number };
        };
      };
      readonly wasteSummary: { readonly maxTurnsCount: number };
    };
    assert.equal(bJson.kpiRollup.tokenUsage.totalCacheCreationTokens, 4_000);
    assert.equal(bJson.spendBreakdown.spendByCategory.evals.costUsd, 0.65);
    assert.equal(bJson.wasteSummary.maxTurnsCount, 1);
    assert.equal(
      JSON.stringify(bJson).includes("sk-ant-should-never-appear"),
      false,
    );

    const htmlRes = await fetch(`${server.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /data-section="spend-waste"/u);
    assert.match(html, /Quota, Spend &amp; Waste Breakdown/u);
    assert.match(html, /CacheCreate 4\.0k/u);
    assert.match(html, /Automation \$1\.75 \/ Evals \$0\.65 \/ Maint \$0\.25/u);
    assert.match(html, /CLAUDE_PRIMARY_OAUTH/u);
    assert.match(html, /claude-opus-4-6/u);
    assert.match(html, /quota-exhausted: 1/u);
    assert.equal(html.includes("sk-ant-should-never-appear"), false);
    assert.doesNotMatch(html, /\bNaN\b/u);
    assert.doesNotMatch(html, /\bundefined\b/u);
    assert.doesNotMatch(html, /\u2014/u);
  } finally {
    await server.close();
  }
});

test("web-ui render cache compares budget fields by value across fresh snapshot objects and invalidates when budget changes", async () => {
  const observedAt = "2026-12-12T12:00:00Z";
  const status = computeFleetStatus([], { observedAt });
  const bottlenecks = analyzeBottlenecks({ observedAt, events: [] });
  const traces = queryTraces([], { observedAt });
  let remaining = 4800;
  let historyReads = 0;

  const server = await startDashboardServer({
    getSnapshot: () => ({
      status,
      bottlenecks,
      traces,
      get history() {
        historyReads += 1;
        return [];
      },
      budget: Object.freeze({
        requestsSent: 10,
        notModifiedHits: 5,
        remaining,
        limit: 5000,
        resetAtIso: "2026-12-12T13:00:00Z",
        peakUtilizationRatio: 0.04,
      }),
    }),
  });
  try {
    interface BudgetStatePayload {
      readonly snapshot: { readonly budget: { readonly remaining: number } };
    }
    const r1 = await fetch(`${server.url}/api/state`);
    assert.equal(r1.status, 200);
    const s1 = (await r1.json()) as BudgetStatePayload;
    assert.equal(s1.snapshot.budget.remaining, 4800);
    const readsAfterFirst = historyReads;
    assert.ok(readsAfterFirst > 0);

    const r2 = await fetch(`${server.url}/api/state`);
    assert.equal(r2.status, 200);
    const s2 = (await r2.json()) as BudgetStatePayload;
    assert.equal(s2.snapshot.budget.remaining, 4800);
    assert.equal(
      historyReads,
      readsAfterFirst,
      "second request with fresh equal budget object must hit render cache",
    );

    remaining = 4750;
    const r3 = await fetch(`${server.url}/api/state`);
    assert.equal(r3.status, 200);
    const s3 = (await r3.json()) as BudgetStatePayload;
    assert.equal(s3.snapshot.budget.remaining, 4750);
    assert.ok(
      historyReads > readsAfterFirst,
      "changing budget field value must invalidate render cache",
    );
  } finally {
    await server.close();
  }
});

test("startDashboardServer integrates SSE /api/events, /api/runs inspection, HIL dispatch/signal, and secret scrubbing", async () => {
  const observedAt = "2026-12-16T04:00:00Z";
  const dir = mkdtempSync(path.join(os.tmpdir(), "web-ui-full-"));
  const artifactsDir = path.join(dir, "runs");
  const runDir = path.join(artifactsDir, "run-501");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    path.join(runDir, "run-result.v1.json"),
    JSON.stringify({
      schemaVersion: 1,
      runId: "run-501",
      stage: "work",
      status: "pass",
      harness: "claude-code",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      stopReason: "completed",
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        contextWindowTokens: 200_000,
      },
      cost: { amountUsd: 0.01, source: "cli-reported" },
      durationMs: 1000,
      turnsUsed: 1,
      recordedAt: observedAt,
    }),
  );
  writeFileSync(
    path.join(runDir, "canonical-transcript.v1.jsonl"),
    `${JSON.stringify({
      schemaVersion: 1,
      sequence: 0,
      timestamp: observedAt,
      kind: "session.start",
      harness: "claude-code",
      text: "hello ghp_hiddenSecret9999",
    })}\n`,
  );

  const execCalls: Array<{
    readonly file: string;
    readonly args: readonly string[];
    readonly shell: boolean;
  }> = [];
  const server = await startDashboardServer({
    runArtifactsDir: artifactsDir,
    heartbeatIntervalMs: 40,
    hil: {
      allowedRepositories: ["acme/web"],
      execFileImpl: async (file, args, opts) => {
        execCalls.push({ file, args, shell: opts.shell });
        return { stdout: "", stderr: "" };
      },
    },
    getSnapshot: () => ({
      status: computeFleetStatus([], { observedAt }),
      bottlenecks: analyzeBottlenecks({ observedAt, events: [] }),
      traces: queryTraces([], { observedAt }),
      collector: {
        discoveryMode: "configured",
        cycleCount: 1,
        errors: [
          {
            repository: "acme/web",
            message: "failed auth Bearer secretToken1234",
          },
        ],
      },
    }),
  });

  const sseAbort = new AbortController();
  try {
    const html = await (await fetch(`${server.url}/`)).text();
    assert.match(html, /data-section="live-console"/u);
    assert.match(html, /id="sse-status"/u);
    assert.match(html, /id="runs-list"/u);
    assert.match(html, /id="run-inspector-drawer"/u);
    assert.match(html, /id="hil-dispatch-btn"/u);
    assert.match(html, /id="hil-signal-btn"/u);
    assert.equal(html.includes("secretToken1234"), false);

    const collectionHtml = await (
      await fetch(`${server.url}/?view=collection`)
    ).text();
    assert.equal(collectionHtml.includes("secretToken1234"), false);
    assert.match(collectionHtml, /\[REDACTED\]/u);

    const health = (await (await fetch(`${server.url}/healthz`)).json()) as {
      readonly collector: {
        readonly errors: readonly { readonly message: string }[];
      };
    };
    assert.equal(JSON.stringify(health).includes("secretToken1234"), false);
    assert.match(health.collector.errors[0]?.message ?? "", /\[REDACTED\]/u);

    const runsJson = (await (await fetch(`${server.url}/api/runs`)).json()) as {
      readonly runs: readonly { readonly runId: string }[];
    };
    assert.equal(runsJson.runs.length, 1);
    assert.equal(runsJson.runs[0]?.runId, "run-501");

    const txJson = await (
      await fetch(`${server.url}/api/runs/run-501/transcript`)
    ).json();
    assert.equal(
      JSON.stringify(txJson).includes("ghp_hiddenSecret9999"),
      false,
    );

    const resJson = (await (
      await fetch(`${server.url}/api/runs/run-501/result`)
    ).json()) as {
      readonly result: { readonly usage: { readonly inputTokens: number } };
    };
    assert.equal(resJson.result.usage.inputTokens, 100);

    const sseRes = await fetch(`${server.url}/api/events`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();

    const session = (await (
      await fetch(`${server.url}/api/session`)
    ).json()) as { readonly csrfToken: string };
    const dispatchRes = await fetch(`${server.url}/api/hil/dispatch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-console-token": session.csrfToken,
      },
      body: JSON.stringify({
        repository: "acme/web",
        workflow: "explore.yml",
        ref: "main",
      }),
    });
    assert.equal(dispatchRes.status, 202);
    assert.equal(execCalls.length, 1);

    const decoder = new TextDecoder();
    let sseBuf = "";
    const deadline = Date.now() + 3000;
    while (!sseBuf.includes("stage.queued") && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseBuf += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(sseBuf, /event: stage\.queued/u);
    assert.match(sseBuf, /explore\.yml/u);
    await reader.cancel();
  } finally {
    sseAbort.abort();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
