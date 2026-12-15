import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import { buildDashboardViewModel } from "../dashboard/index.mjs";
import {
  computeMainRedDurationMs,
  createMonitorDaemon,
  extractMainBranchCiEvents,
} from "./index.mjs";

/**
 * Build a synthetic page of completed default-branch runs ordered newest-first.
 * @param {{
 *   readonly startId: number;
 *   readonly count: number;
 *   readonly startMs: number;
 *   readonly stepMs: number;
 *   readonly path?: string;
 *   readonly event?: string;
 *   readonly conclusions?: ReadonlyMap<number, string>;
 * }} opts
 * @returns {Record<string, unknown>[]}
 */
function buildRunPage(opts) {
  const workflowPath = opts.path ?? ".github/workflows/pr-require-checks.yml";
  const event = opts.event ?? "push";
  return Array.from({ length: opts.count }, (_, idx) => {
    const id = opts.startId - idx;
    return {
      id,
      path: workflowPath,
      head_branch: "main",
      event,
      status: "completed",
      conclusion: opts.conclusions?.get(id) ?? "success",
      updated_at: new Date(opts.startMs - idx * opts.stepMs).toISOString(),
    };
  });
}

/**
 * Run a single monitor daemon cycle while recording primary and fallback main-branch run URLs.
 * @param {{
 *   readonly observedAt: string;
 *   readonly repo?: string;
 *   readonly onPrimaryPage: (page: number) => Response;
 *   readonly onFallbackPage?: (page: number) => Response;
 * }} opts
 */
async function runMainFetchCycle(opts) {
  /** @type {string[]} */
  const primaryUrls = [];
  /** @type {string[]} */
  const fallbackUrls = [];
  const repo = opts.repo ?? "app";

  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo, defaultBranch: "main" }],
    token: "ghs_main_red_fetch_test_token",
    nowMs: () => Date.parse(opts.observedAt),
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("/actions/workflows/pr-require-checks.yml/runs?")) {
        primaryUrls.push(target);
        const page = Number(new URL(target).searchParams.get("page"));
        return opts.onPrimaryPage(page);
      }
      if (target.includes("/actions/runs?branch=")) {
        fallbackUrls.push(target);
        const page = Number(new URL(target).searchParams.get("page"));
        if (opts.onFallbackPage) {
          return opts.onFallbackPage(page);
        }
        throw new Error(`unexpected fallback request: ${target}`);
      }
      if (target.includes("/actions/runs?per_page=")) {
        return new Response(JSON.stringify({ workflow_runs: [] }), {
          status: 200,
        });
      }
      if (target.includes("/actions/artifacts?")) {
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({ data: { repository: { issues: { nodes: [] } } } }),
          { status: 200 },
        );
      }
      if (target.includes("/contents/automation.json")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const state = await daemon.runCycle();
  daemon.stop();
  return { state, primaryUrls, fallbackUrls };
}

test("fetchMainBranchRuns queries pr-require-checks.yml first, paginates 1-2 pages, stops early at 7d boundary, and skips repo-wide fallback", async () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const observedMs = Date.parse(observedAt);
  const hourMs = 3_600_000;

  const page1 = buildRunPage({
    startId: 6200,
    count: 100,
    startMs: observedMs,
    stepMs: hourMs,
  });
  const page2 = buildRunPage({
    startId: 6101,
    count: 100,
    startMs: observedMs - 99 * hourMs,
    stepMs: hourMs,
    conclusions: new Map([[6100, "failure"]]),
  });

  const result = await runMainFetchCycle({
    observedAt,
    repo: "busy-workflows",
    onPrimaryPage: (page) => {
      if (page === 1) {
        return new Response(JSON.stringify({ workflow_runs: page1 }), {
          status: 200,
        });
      }
      if (page === 2) {
        return new Response(JSON.stringify({ workflow_runs: page2 }), {
          status: 200,
        });
      }
      throw new Error(`unexpected primary page ${page} after 7d boundary`);
    },
  });

  assert.equal(result.primaryUrls.length, 2);
  assert.equal(result.fallbackUrls.length, 0);
  assert.equal(result.state.errors.length, 0);
  assert.match(
    result.primaryUrls[0] ?? "",
    /\/actions\/workflows\/pr-require-checks\.yml\/runs\?branch=main&status=completed&per_page=100&page=1$/u,
  );
  assert.match(
    result.primaryUrls[1] ?? "",
    /\/actions\/workflows\/pr-require-checks\.yml\/runs\?branch=main&status=completed&per_page=100&page=2$/u,
  );
  assert.equal(result.state.mainRedDurationMs, hourMs);
});

test("fetchMainBranchRuns falls back to branch=main&event=push on HTTP 404 for pr-require-checks.yml and preserves pagination and fail-closed semantics", async () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const observedMs = Date.parse(observedAt);
  const hourMs = 3_600_000;

  const fallbackPage1 = buildRunPage({
    startId: 7200,
    count: 100,
    startMs: observedMs,
    stepMs: hourMs,
    path: ".github/workflows/ci.yml",
  });
  const fallbackPage2 = buildRunPage({
    startId: 7101,
    count: 100,
    startMs: observedMs - 99 * hourMs,
    stepMs: hourMs,
    path: ".github/workflows/ci.yml",
    conclusions: new Map([[7100, "failure"]]),
  });

  const coveredFallback = await runMainFetchCycle({
    observedAt,
    repo: "legacy-ci",
    onPrimaryPage: (page) => {
      assert.equal(page, 1);
      return new Response("Not Found", { status: 404 });
    },
    onFallbackPage: (page) => {
      if (page === 1) {
        return new Response(JSON.stringify({ workflow_runs: fallbackPage1 }), {
          status: 200,
        });
      }
      if (page === 2) {
        return new Response(JSON.stringify({ workflow_runs: fallbackPage2 }), {
          status: 200,
        });
      }
      throw new Error(`unexpected fallback page ${page} after early stop`);
    },
  });

  assert.equal(coveredFallback.primaryUrls.length, 1);
  assert.equal(coveredFallback.fallbackUrls.length, 2);
  assert.equal(coveredFallback.state.errors.length, 0);
  assert.match(
    coveredFallback.fallbackUrls[0] ?? "",
    /\/actions\/runs\?branch=main&event=push&status=completed&per_page=100&page=1$/u,
  );
  assert.match(
    coveredFallback.fallbackUrls[1] ?? "",
    /\/actions\/runs\?branch=main&event=push&status=completed&per_page=100&page=2$/u,
  );
  assert.equal(coveredFallback.state.mainRedDurationMs, hourMs);

  const fifteenMinMs = 15 * 60_000;
  const cappedFallback = await runMainFetchCycle({
    observedAt,
    repo: "very-busy-legacy",
    onPrimaryPage: () => new Response("Not Found", { status: 404 }),
    onFallbackPage: (page) => {
      const pageRuns = buildRunPage({
        startId: 8900 - (page - 1) * 100,
        count: 100,
        startMs: observedMs - (page - 1) * 100 * fifteenMinMs,
        stepMs: fifteenMinMs,
        path: ".github/workflows/ci.yml",
      });
      return new Response(JSON.stringify({ workflow_runs: pageRuns }), {
        status: 200,
      });
    },
  });

  assert.equal(cappedFallback.primaryUrls.length, 1);
  assert.equal(cappedFallback.fallbackUrls.length, 5);
  assert.equal(cappedFallback.state.mainRedDurationMs, null);

  const primaryErrorNoFallback = await runMainFetchCycle({
    observedAt,
    repo: "broken-primary",
    onPrimaryPage: () => new Response("unprocessable", { status: 422 }),
  });

  assert.equal(primaryErrorNoFallback.primaryUrls.length, 1);
  assert.equal(primaryErrorNoFallback.fallbackUrls.length, 0);
  assert.equal(primaryErrorNoFallback.state.errors.length, 1);
  assert.equal(primaryErrorNoFallback.state.mainRedDurationMs, null);
});

test("extractMainBranchCiEvents counts scheduled main runs for MAIN_CI_WORKFLOW_STEMS while excluding non-CI scheduled workflows and non-main events", () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const events = extractMainBranchCiEvents(
    [
      {
        id: 101,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T00:00:00Z",
      },
      {
        id: 102,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "success",
        updated_at: "2026-12-06T12:00:00Z",
      },
      {
        id: 103,
        path: ".github/workflows/maintenance-cleanup.yml",
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T06:00:00Z",
      },
      {
        id: 104,
        path: ".github/workflows/automation-loop.yml",
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T06:30:00Z",
      },
      {
        id: 105,
        path: ".github/workflows/admit-work-items.yml",
        head_branch: "main",
        event: "schedule",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-06T07:00:00Z",
      },
      {
        id: 106,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "pull_request",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-07T01:00:00Z",
      },
      {
        id: 107,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "merge_group",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-07T02:00:00Z",
      },
      {
        id: 108,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-07T03:00:00Z",
      },
      {
        id: 109,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "main",
        event: "release",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-07T04:00:00Z",
      },
      {
        id: 110,
        path: ".github/workflows/pr-require-checks.yml",
        head_branch: "feat/non-default",
        event: "schedule",
        status: "completed",
        conclusion: "failure",
        updated_at: "2026-12-07T05:00:00Z",
      },
    ],
    "acme/scheduled-repo",
    "main",
    observedAt,
  );

  assert.deepEqual(
    events.map((e) => e.runId),
    [101, 102],
  );
  assert.equal(computeMainRedDurationMs(events, observedAt), 12 * 3_600_000);
});

test("createMonitorDaemon produces live pass/fail mainRedDurationMs for a repo running pr-require-checks.yml on schedule", async () => {
  const observedAt = "2026-12-07T12:00:00Z";
  const observedMs = Date.parse(observedAt);
  const twelveHoursMs = 12 * 3_600_000;
  const greenBottlenecks = analyzeBottlenecks({
    observedAt,
    events: [{ kind: "merge-queue", evicted: false, residencyMs: 60_000 }],
  });

  const greenScheduledRuns = buildRunPage({
    startId: 4014,
    count: 14,
    startMs: observedMs,
    stepMs: twelveHoursMs,
    event: "schedule",
  });
  const greenResult = await runMainFetchCycle({
    observedAt,
    repo: "scheduled-only",
    onPrimaryPage: () =>
      new Response(JSON.stringify({ workflow_runs: greenScheduledRuns }), {
        status: 200,
      }),
  });

  assert.equal(greenResult.primaryUrls.length, 1);
  assert.equal(greenResult.fallbackUrls.length, 0);
  assert.equal(greenResult.state.mainRedDurationMs, 0);
  const greenVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: greenResult.state.mainRedDurationMs,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    greenVm.dodScorecard.items.find((i) => i.id === "merge-queue-health")
      ?.status,
    "pass",
  );

  const redScheduledRuns = buildRunPage({
    startId: 4014,
    count: 14,
    startMs: observedMs,
    stepMs: twelveHoursMs,
    event: "schedule",
    conclusions: new Map([[4012, "failure"]]),
  });
  const redResult = await runMainFetchCycle({
    observedAt,
    repo: "scheduled-only",
    onPrimaryPage: () =>
      new Response(JSON.stringify({ workflow_runs: redScheduledRuns }), {
        status: 200,
      }),
  });

  assert.equal(redResult.state.mainRedDurationMs, twelveHoursMs);
  const redVm = buildDashboardViewModel(
    {
      bottlenecks: greenBottlenecks,
      mainRedDurationMs: redResult.state.mainRedDurationMs,
    },
    { generatedAt: observedAt },
  );
  assert.equal(
    redVm.dodScorecard.items.find((i) => i.id === "merge-queue-health")?.status,
    "fail",
  );
});
