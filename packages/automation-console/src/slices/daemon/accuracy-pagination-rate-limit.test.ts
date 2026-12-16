import assert from "node:assert/strict";
import { test } from "node:test";

import { createGitHubEtagClient, fetchRepoSnapshot } from "./index.ts";

test("fetchRepoSnapshot paginates GraphQL open agent-ready issues across multiple pages and caps at 5 pages", async () => {
  let nextIssue = 0;
  const makeNodes = (readyCount: number, nonReadyCount: number) => [
    ...Array.from({ length: readyCount }, () => ({
      number: ++nextIssue,
      issueFieldValues: {
        nodes: [{ name: "agent-ready", field: { name: "Work status" } }],
      },
    })),
    ...Array.from({ length: nonReadyCount }, () => ({
      number: ++nextIssue,
      issueFieldValues: {
        nodes: [{ name: "backlog", field: { name: "Work status" } }],
      },
    })),
  ];

  const seenCursors: (string | null)[] = [];
  const multiPageClient = createGitHubEtagClient({
    token: "ghs_paginated_issues_token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (
        target.endsWith(
          "/pulls?state=open&sort=updated&direction=desc&per_page=50",
        )
      ) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          readonly query: string;
          readonly variables?: { readonly endCursor?: string | null };
        };
        const cursor = body.variables?.endCursor ?? null;
        seenCursors.push(cursor);
        assert.match(String(body.query), /\$endCursor:\s*String/u);
        assert.match(String(body.query), /pageInfo\s*\{/u);
        if (cursor === null) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: true, endCursor: "cursor-p2" },
                    nodes: makeNodes(23, 77),
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (cursor === "cursor-p2") {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: true, endCursor: "cursor-p3" },
                    nodes: makeNodes(35, 65),
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: "cursor-end" },
                  nodes: makeNodes(25, 10),
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const snap = await fetchRepoSnapshot(
    multiPageClient,
    { owner: "acme", repo: "large-backlog" },
    "2026-12-06T12:00:00Z",
  );
  assert.deepEqual(seenCursors, [null, "cursor-p2", "cursor-p3"]);
  assert.equal(snap.openReadyIssues, 83);

  let cappedPageCalls = 0;
  const cappedClient = createGitHubEtagClient({
    token: "ghs_capped_issues_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (
        target.endsWith(
          "/pulls?state=open&sort=updated&direction=desc&per_page=50",
        )
      ) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        cappedPageCalls += 1;
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  pageInfo: {
                    hasNextPage: true,
                    endCursor: `cursor-${cappedPageCalls + 1}`,
                  },
                  nodes: makeNodes(10, 90),
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const cappedSnap = await fetchRepoSnapshot(
    cappedClient,
    { owner: "acme", repo: "huge-backlog" },
    "2026-12-06T12:00:00Z",
  );
  assert.equal(cappedPageCalls, 5);
  assert.equal(cappedSnap.openReadyIssues, 50);
  assert.ok(cappedSnap.gaps?.some((g) => g.reason.includes("500")));
});

test("GitHubEtagClient separates REST and GraphQL rate-limit pools and resets peak utilization on hourly window rollover", async () => {
  let now = Date.parse("2026-12-06T11:30:00Z");
  const window1ResetSec = Math.floor(Date.parse("2026-12-06T12:00:00Z") / 1000);
  const window2ResetSec = Math.floor(Date.parse("2026-12-06T13:00:00Z") / 1000);
  let restStep = 0;
  let gqlStep = 0;

  const client = createGitHubEtagClient({
    token: "ghs_rate_pool_token",
    nowMs: () => now,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/graphql")) {
        gqlStep += 1;
        if (gqlStep === 1) {
          return new Response(JSON.stringify({ data: { ok: true } }), {
            status: 200,
            headers: {
              "x-ratelimit-resource": "graphql",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "1935",
              "x-ratelimit-reset": String(window1ResetSec),
            },
          });
        }
        return new Response(JSON.stringify({ data: { ok: true } }), {
          status: 200,
          headers: {
            "x-ratelimit-resource": "graphql",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4660",
            "x-ratelimit-reset": String(window2ResetSec),
          },
        });
      }
      restStep += 1;
      if (restStep === 1) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: {
            "x-ratelimit-resource": "core",
            "x-ratelimit-limit": "15000",
            "x-ratelimit-remaining": "14715",
            "x-ratelimit-reset": String(window1ResetSec),
          },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: {
          "x-ratelimit-resource": "core",
          "x-ratelimit-limit": "15000",
          "x-ratelimit-remaining": "14715",
          "x-ratelimit-reset": String(window2ResetSec),
        },
      });
    },
  });

  await client.getJson("/repos/acme/app/pulls?state=open");
  const restOnly = client.getBudgetState();
  assert.equal(restOnly.limit, 15000);
  assert.equal(restOnly.remaining, 14715);
  assert.equal(restOnly.peakUtilizationRatio, 0.019);

  await client.postGraphql("query { viewer { login } }", {});
  const duringBurst = client.getBudgetState();
  assert.equal(duringBurst.peakUtilizationRatio, 0.613);
  assert.equal(duringBurst.limit, 5000);
  assert.equal(duringBurst.remaining, 1935);
  assert.equal(duringBurst.resetAtIso, "2026-12-06T12:00:00.000Z");

  now = Date.parse("2026-12-06T12:05:00Z");
  await client.getJson("/repos/acme/app/pulls?state=open&page=2");
  const afterRestRolloverOnly = client.getBudgetState();
  assert.equal(afterRestRolloverOnly.peakUtilizationRatio, 0.019);
  assert.equal(afterRestRolloverOnly.limit, 15000);
  assert.equal(afterRestRolloverOnly.remaining, 14715);

  await client.postGraphql("query { viewer { login } }", {});
  const afterBothRollover = client.getBudgetState();
  assert.equal(afterBothRollover.peakUtilizationRatio, 0.068);
  assert.equal(afterBothRollover.limit, 5000);
  assert.equal(afterBothRollover.remaining, 4660);
  assert.equal(afterBothRollover.resetAtIso, "2026-12-06T13:00:00.000Z");
});
