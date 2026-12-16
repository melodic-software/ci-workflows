import assert from "node:assert/strict";
import { test } from "node:test";
import { computeFleetStatus } from "../status/index.ts";
import {
  createGitHubEtagClient,
  createMonitorDaemon,
  fetchRepoSnapshot,
  mapWorkflowRunsToEvents,
} from "./index.ts";
import { createTelemetryCollector } from "./telemetry-collector.ts";
import { mergeAndDedupeRuns } from "./workflow-pages.ts";

const at = "2026-12-08T01:23:45Z";
const repo = { owner: "org", repo: "project" };
const more = { link: '<https://api.github.com/page2>; rel="next"' };
const complete = { hasNextPage: false };

interface SampleOptions {
  readonly count?: number;
  readonly checks?: number;
  readonly threads?: number;
  readonly duplicate?: boolean;
  readonly changed?: boolean;
  readonly reviews?: number;
  readonly partial?: boolean;
}

async function sample({
  count = 1,
  checks = 1,
  threads = 0,
  duplicate = false,
  changed = false,
  reviews,
  partial = false,
}: SampleOptions) {
  const items = Array.from({ length: Math.min(count, 50) }, (_, i) => ({
    number: i + 1,
    head: { sha: (i + 1).toString(16).padStart(40, "0") },
    base: { ref: "main" },
  }));
  let reads = 0;
  const client = createGitHubEtagClient({
    token: "test",
    maxRetries: 0,
    fetchImpl: async (url, init) => {
      const route = String(url);
      if (route.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body)) as {
          readonly query: string;
        };
        if (body.query.includes("MonitorOpenReadyIssues")) {
          return Response.json({
            data: { repository: { issues: { pageInfo: complete, nodes: [] } } },
          });
        }
        assert.match(body.query, /headRefOid/u);
        assert.match(body.query, /UPDATED_AT/u);
        const nodes = items
          .map((p) => ({
            number: p.number,
            headRefOid: changed ? "new" : p.head.sha,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            reviewThreads: {
              pageInfo: { hasNextPage: threads > 100 },
              nodes: Array.from({ length: Math.min(threads, 100) }, (_, i) => ({
                id: String(i),
                isResolved: true,
                isOutdated: false,
                path: "file.ts",
              })),
            },
          }))
          .reverse();
        return Response.json({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: count > 50 },
                nodes: reviews === undefined ? nodes : [],
              },
            },
          },
          ...(partial ? { errors: [{ message: "partial response" }] } : {}),
        });
      }
      if (route.includes("pulls?")) {
        assert.match(route, /sort=updated&direction=desc&per_page=50/u);
        return Response.json(duplicate ? [...items, ...items] : items, {
          headers: count > 50 ? more : {},
        });
      }
      if (route.includes("/check-runs?")) {
        reads++;
        return Response.json({
          total_count: checks,
          check_runs: Array.from({ length: Math.min(checks, 100) }, (_, i) => ({
            id: i + 1,
            name: i ? `Job ${i}` : "CI Status",
            status: "completed",
            conclusion: "success",
          })),
        });
      }
      if (route.includes("/reviews?"))
        return Response.json(
          Array.from({ length: Math.min(reviews ?? 0, 100) }, (_, i) => ({
            user: { login: "user" },
            state: i ? "APPROVED" : "CHANGES_REQUESTED",
          })),
          { headers: (reviews ?? 0) > 100 ? more : {} },
        );
      return Response.json({ mergeable: true });
    },
  });
  const snapshot = await fetchRepoSnapshot(client, repo, at);
  assert.equal(reads, items.length);
  return computeFleetStatus([snapshot]).repositories[0];
}

test("open PR order matches by identity and head and only a real next page is truncated", async () => {
  for (const count of [0, 49, 50, 51]) {
    const r = await sample({ count });
    assert.equal(r?.prCount, Math.min(count, 50));
    assert.equal(r?.readyCount, r?.prCount);
    assert.equal(!!r?.gaps?.length, count > 50);
  }
  const repeated = await sample({ count: 2, duplicate: true });
  assert.equal(repeated?.prCount, 2);
  assert.ok(repeated?.gaps?.some((g) => g.reason.includes("duplicate")));
  for (const r of [
    await sample({ changed: true }),
    await sample({ partial: true }),
  ]) {
    assert.equal(r?.readyCount, 0);
    assert.ok(r?.gaps?.length);
  }
});
test("incomplete check runs, review threads and REST-only reviews cannot establish readiness", async () => {
  for (const count of [99, 100, 101]) {
    for (const options of [{ checks: count }, { threads: count }]) {
      const r = await sample(options);
      assert.equal(r?.readyCount, count > 100 ? 0 : 1);
      assert.equal(r?.waitingCount, count > 100 ? 1 : 0);
      assert.equal(!!r?.gaps?.length, count > 100);
    }
    const fallback = await sample({ reviews: count });
    assert.equal(fallback?.readyCount, 0);
    assert.equal(
      fallback?.gaps?.some((g) => g.source === "Reviews"),
      count > 100,
    );
  }
});
test("incomplete fields and repeated cursors preserve verified distinct issues", async () => {
  let pages = 0;
  const client = createGitHubEtagClient({
    token: "test",
    fetchImpl: async (url) => {
      if (!String(url).endsWith("/graphql")) return Response.json([]);
      pages++;
      const ready = {
        number: 1,
        issueFieldValues: {
          pageInfo: complete,
          nodes: [{ name: "agent-ready", field: { name: "Work status" } }],
        },
      };
      return Response.json({
        data: {
          repository: {
            issues: {
              nodes: [
                ready,
                { number: 2 },
                {
                  number: 3,
                  issueFieldValues: {
                    pageInfo: { hasNextPage: true },
                    nodes: [],
                  },
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: "a" },
            },
          },
        },
      });
    },
  });
  const snapshot = await fetchRepoSnapshot(client, repo, at);
  assert.equal(snapshot.openReadyIssues, 1);
  assert.equal(pages, 2);
  for (const reason of [
    "Duplicate",
    "cursor",
    "10 issue fields",
    "unavailable",
  ])
    assert.ok(
      snapshot.gaps?.some((g) => g.reason.includes(reason)),
      reason,
    );
});
test("conditional reads keep next-page information with the body", async () => {
  let calls = 0;
  const client = createGitHubEtagClient({
    fetchImpl: async () =>
      ++calls === 1
        ? Response.json([], { headers: { ...more, etag: '"x"' } })
        : new Response(null, { status: 304 }),
  });
  const first = await client.getJson("/pulls");
  const second = await client.getJson("/pulls");
  assert.equal(first.hasNextPage, true);
  assert.equal(second.fromCache, true);
  assert.equal(second.hasNextPage, true);
});
test("the last successful snapshot remains dated during an outage and recovers", async () => {
  let fail = true;
  let n = Date.parse(at);
  const daemon = createMonitorDaemon({
    repos: [repo],
    token: null,
    nowMs: () => n,
    resolveGhqRoot: () => null,
    fetchRepo: async (r, observedAt) => {
      if (fail) throw new Error("offline");
      return { ...r, observedAt, prs: [] };
    },
  });
  const cold = await daemon.runCycle();
  assert.equal(cold.status.summary.repoCount, 0);
  assert.equal(cold.collector.lastSuccessAt, undefined);
  fail = false;
  const first = await daemon.runCycle();
  n += 60000;
  fail = true;
  const stale = await daemon.runCycle();
  assert.equal(stale.status.repositories[0]?.stale, true);
  assert.equal(
    stale.status.repositories[0]?.lastSuccessAt,
    first.status.observedAt,
  );
  assert.equal(stale.collector.lastSuccessAt, first.collector.completedAt);
  assert.notEqual(stale.collector.completedAt, first.collector.completedAt);
  fail = false;
  const recovered = await daemon.runCycle();
  assert.ok(!recovered.status.repositories[0]?.stale);
  assert.ok(recovered.collector.durationsMs);
  assert.equal(
    recovered.collector.lastSuccessAt,
    recovered.collector.completedAt,
  );
  daemon.stop();
});
test("hosted work uses the latest attempt and never duplicates richer evidence", () => {
  const run = {
    id: 7,
    run_attempt: 1,
    path: ".github/workflows/implement-work-item.yml",
    status: "completed",
    conclusion: "failure",
    created_at: "2026-12-08T01:20:00Z",
    run_started_at: "2026-12-08T01:21:00Z",
    updated_at: at,
  };
  const retry = { ...run, run_attempt: 2, conclusion: "success" };
  const data = mergeAndDedupeRuns([[run], [retry, run]]);
  assert.deepEqual(data, [retry]);
  const events = mapWorkflowRunsToEvents(
    data,
    "org/project",
    new Set(),
    new Set(),
    at,
  );
  assert.equal(
    events.filter((e) => e.kind === "workflow-run" && e.stage === "work")
      .length,
    1,
  );
  const richer = mapWorkflowRunsToEvents(
    data,
    "org/project",
    new Set(["7"]),
    new Set(["7"]),
    at,
  );
  assert.deepEqual(
    richer.map((e) => e.kind),
    ["runner-queue-wait"],
  );
});

test("identical outcomes count once and separate attempts and legs survive", async () => {
  const collector = createTelemetryCollector({
    client: createGitHubEtagClient(),
  });
  const e = {
    kind: "lane-outcome",
    repository: "org/project",
    lane: "work",
    spanId: "a",
    runId: 1,
    runAttempt: 1,
    legId: "first",
    costUsd: 0.5,
  };
  const records = await collector.collectCycle({
    targets: [],
    snapshots: [],
    observedAt: at,
    fileEvents: [
      e,
      { ...e },
      { ...e, runAttempt: 2 },
      { ...e, legId: "second" },
    ],
  });
  assert.equal(records.length, 3);
});
