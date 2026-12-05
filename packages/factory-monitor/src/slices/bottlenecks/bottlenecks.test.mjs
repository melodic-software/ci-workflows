import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeBottlenecks, renderBottlenecksOutput } from "./index.mjs";

const SHA = "b".repeat(40);

test("bottlenecks slice ranks KPI anomalies and PR blockers and formats --json / --pretty", () => {
  const report = analyzeBottlenecks({
    observedAt: "2026-12-03T12:00:00Z",
    events: [
      { kind: "e2e-lead-time", leadTimeMs: 90_000_000 },
      { kind: "merge-queue", evicted: true, residencyMs: 500_000 },
      { kind: "concurrency-sample", activeSlots: 4, maxConcurrent: 4 },
      { kind: "pr-merge", autonomous: false, reverted: true },
    ],
    repoSnapshots: [
      {
        owner: "org",
        repo: "repo-a",
        observedAt: "2026-12-03T12:00:00Z",
        prs: [
          {
            number: 19,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "CONFLICTING",
            reviewDecision: "APPROVED",
            checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: true,
            ownerGatePending: false,
          },
        ],
      },
    ],
  });

  assert.equal(report.schemaVersion, 1);
  assert.ok(report.bottlenecks.length >= 4);
  assert.equal(report.bottlenecks[0]?.severity, "high");

  const json = JSON.parse(renderBottlenecksOutput(report, { ndjson: true }));
  assert.equal(json.kind, "bottlenecks");
  assert.equal(json.kpiRollup.mergeQueue.evictedCount, 1);

  const pretty = renderBottlenecksOutput(report, { pretty: true });
  assert.match(pretty, /Factory KPI Scorecard/u);
  assert.match(pretty, /Active Bottlenecks/u);
  assert.match(pretty, /PR #19 blocked on conflicts/u);
});

test("bottlenecks slice emits low (>=4h), medium (>=24h), and high (>=72h) PR-age alerts and ignores <4h PRs", () => {
  const report = analyzeBottlenecks({
    observedAt: "2026-12-05T12:00:00Z",
    repoSnapshots: [
      {
        owner: "acme",
        repo: "svc",
        observedAt: "2026-12-05T12:00:00Z",
        prs: [],
        prTimestamps: [
          { number: 1, createdAt: "2026-12-05T10:00:00Z" },
          { number: 2, createdAt: "2026-12-05T07:00:00Z" },
          { number: 3, createdAt: "2026-12-04T06:00:00Z" },
          { number: 4, createdAt: "2026-12-01T12:00:00Z" },
        ],
      },
    ],
  });

  const prAges = report.bottlenecks.filter((b) => b.category === "pr-age");
  assert.equal(prAges.length, 3);
  const byId = new Map(prAges.map((b) => [b.id, b]));
  assert.equal(byId.has("pr-age-acme/svc-1"), false);
  assert.equal(byId.get("pr-age-acme/svc-2")?.severity, "low");
  assert.equal(byId.get("pr-age-acme/svc-3")?.severity, "medium");
  assert.equal(byId.get("pr-age-acme/svc-4")?.severity, "high");
});
