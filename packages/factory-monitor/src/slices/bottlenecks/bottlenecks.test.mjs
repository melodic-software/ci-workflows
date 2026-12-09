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

test("bottlenecks collapses duplicate failing check names and downgrades draft PRs to low draft-pr", () => {
  const report = analyzeBottlenecks({
    observedAt: "2026-12-06T12:00:00Z",
    repoSnapshots: [
      {
        owner: "acme",
        repo: "api",
        observedAt: "2026-12-06T12:00:00Z",
        prs: [
          {
            number: 21,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [
              { name: "CI Status", kind: "check", state: "FAILURE" },
              { name: "CI Status", kind: "check", state: "FAILURE" },
              { name: "CI Status", kind: "check", state: "FAILURE" },
              { name: "CI Status", kind: "check", state: "FAILURE" },
              { name: "Lint", kind: "check", state: "FAILURE" },
            ],
            unresolvedThreads: [],
            hadPreviousPassingCi: false,
            ownerGatePending: false,
          },
          {
            number: 22,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: true,
            mergeable: "MERGEABLE",
            reviewDecision: null,
            checks: [
              { name: "CI Status", kind: "check", state: "FAILURE" },
              { name: "CI Status", kind: "check", state: "FAILURE" },
            ],
            unresolvedThreads: [],
            hadPreviousPassingCi: false,
            ownerGatePending: false,
          },
          {
            number: 23,
            headSha: SHA,
            baseRef: "main",
            state: "OPEN",
            isDraft: true,
            mergeable: "MERGEABLE",
            reviewDecision: null,
            checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
            unresolvedThreads: [],
            hadPreviousPassingCi: false,
            ownerGatePending: false,
          },
        ],
      },
    ],
  });

  const byId = new Map(report.bottlenecks.map((b) => [b.id, b]));
  const readyPr = byId.get("pr-blocked-acme/api-21");
  assert.equal(readyPr?.category, "pr-blocker");
  assert.equal(readyPr?.severity, "high");
  assert.equal(
    readyPr?.summary,
    "PR #21 blocked on ci: CI Status failed (x4); Lint failed",
  );

  const draftCiPr = byId.get("pr-blocked-acme/api-22");
  assert.equal(draftCiPr?.category, "draft-pr");
  assert.equal(draftCiPr?.severity, "low");
  assert.match(draftCiPr?.summary ?? "", /CI Status failed \(x2\)/u);

  const draftCleanPr = byId.get("pr-blocked-acme/api-23");
  assert.equal(draftCleanPr?.category, "draft-pr");
  assert.equal(draftCleanPr?.severity, "low");

  const highBlockers = report.bottlenecks.filter((b) => b.severity === "high");
  assert.deepEqual(
    highBlockers.map((b) => b.id),
    ["pr-blocked-acme/api-21"],
  );
});

test("bottlenecks enriches kpi-perf-budget with repository, metric, threshold, and top 10 slowest offenders", () => {
  const events = [
    {
      kind: "perf-check",
      repository: "acme/api",
      workflow: "fast-check",
      durationMs: 120_000,
    },
    {
      kind: "perf-check",
      repository: "acme/api",
      workflow: "at-budget",
      durationMs: 300_000,
    },
    ...Array.from({ length: 12 }, (_, idx) => ({
      kind: idx % 2 === 0 ? "perf-check" : "workflow-run",
      repository: idx % 3 === 0 ? "acme/api" : "acme/web",
      job: `job-slow-${String(idx + 1).padStart(2, "0")}`,
      durationMs: 310_000 + idx * 15_000,
      ...(idx === 11
        ? { url: "https://github.com/acme/web/actions/runs/9012" }
        : {}),
    })),
  ];

  const report = analyzeBottlenecks({
    observedAt: "2026-12-06T12:00:00Z",
    events,
  });

  const perfFinding = report.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget",
  );
  assert.ok(perfFinding, "expected kpi-perf-budget finding");
  assert.equal(perfFinding.repository, "fleet");
  assert.equal(perfFinding.metric, "perfBudget.durationMs");
  assert.equal(perfFinding.threshold, 300_000);
  assert.equal(perfFinding.topOffenders?.length, 10);
  assert.equal(perfFinding.topOffenders?.[0]?.job, "job-slow-12");
  assert.equal(perfFinding.topOffenders?.[0]?.repository, "acme/web");
  assert.equal(perfFinding.topOffenders?.[0]?.durationMs, 475_000);
  assert.equal(
    perfFinding.topOffenders?.[0]?.url,
    "https://github.com/acme/web/actions/runs/9012",
  );
  assert.equal(perfFinding.topOffenders?.[9]?.job, "job-slow-03");
  assert.equal(perfFinding.topOffenders?.[9]?.durationMs, 340_000);
  assert.equal("url" in (perfFinding.topOffenders?.[9] ?? {}), false);

  const singleRepoReport = analyzeBottlenecks({
    observedAt: "2026-12-06T12:00:00Z",
    events: [
      {
        kind: "perf-check",
        repository: "acme/solo",
        workflow: "pr-require-checks",
        durationMs: 420_000,
      },
    ],
  });
  const soloPerf = singleRepoReport.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget",
  );
  assert.equal(soloPerf?.repository, "acme/solo");
  assert.equal(soloPerf?.topOffenders?.length, 1);

  const pretty = renderBottlenecksOutput(report, { pretty: true });
  assert.match(pretty, /Perf Budget Top Offenders/u);
  assert.match(pretty, /job-slow-12/u);
});

test("bottlenecks deduplicates OTel checks lane-outcomes missing repository against matching perf-check workflow runs", () => {
  const report = analyzeBottlenecks({
    observedAt: "2026-12-09T12:00:00Z",
    events: [
      {
        kind: "lane-outcome",
        lane: "checks",
        stage: "checks",
        outcome: "success",
        runId: 9001,
        durationMs: 450_000,
      },
      {
        kind: "perf-check",
        repository: "acme/api",
        workflow: "pr-require-checks",
        name: "PR Require Checks",
        url: "https://github.com/acme/api/actions/runs/9001",
        runId: 9001,
        durationMs: 450_000,
      },
    ],
  });

  assert.equal(report.kpiRollup.perfBudget.checksCount, 1);
  assert.equal(report.kpiRollup.perfBudget.budgetBreaches, 1);
  const perfFinding = report.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget",
  );
  assert.ok(perfFinding);
  assert.equal(perfFinding.repository, "acme/api");
  assert.equal(perfFinding.topOffenders?.length, 1);
  assert.equal(perfFinding.topOffenders?.[0]?.job, "PR Require Checks");
  assert.equal(perfFinding.topOffenders?.[0]?.repository, "acme/api");
  assert.equal(
    perfFinding.topOffenders?.[0]?.url,
    "https://github.com/acme/api/actions/runs/9001",
  );
});

test("bottlenecks preserves distinct multi-shard agent-leg spans so breaching shards surface as offenders", () => {
  const report = analyzeBottlenecks({
    observedAt: "2026-12-09T12:00:00Z",
    events: [
      {
        kind: "lane-outcome",
        lane: "code-review",
        stage: "agent-leg",
        outcome: "success",
        repository: "acme/api",
        runId: 9100,
        spanId: "aaaa000000000001",
        durationMs: 1_000,
      },
      {
        kind: "lane-outcome",
        lane: "code-review",
        stage: "agent-leg",
        outcome: "success",
        repository: "acme/api",
        runId: 9100,
        spanId: "aaaa000000000002",
        durationMs: 600_000,
      },
    ],
  });

  assert.equal(report.kpiRollup.perfBudget.checksCount, 2);
  assert.equal(report.kpiRollup.perfBudget.budgetBreaches, 1);
  assert.equal(report.kpiRollup.perfBudget.maxDurationMs, 600_000);
  const perfFinding = report.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget",
  );
  assert.ok(perfFinding);
  assert.equal(perfFinding.repository, "acme/api");
  assert.equal(perfFinding.topOffenders?.length, 1);
  assert.equal(perfFinding.topOffenders?.[0]?.durationMs, 600_000);
});

test("bottlenecks distinguishes sustained (>5m) from transient runner queue wait and deduplicates per (repo, runId)", () => {
  const transientReport = analyzeBottlenecks({
    observedAt: "2026-12-09T12:00:00Z",
    events: [
      {
        kind: "runner-queue-wait",
        repository: "acme/api",
        runId: 1001,
        workflow: "pr-require-checks",
        queueWaitMs: 360_000,
      },
      {
        kind: "perf-check",
        repository: "acme/api",
        runId: 1001,
        workflow: "pr-require-checks",
        durationMs: 45_000,
        queueWaitMs: 360_000,
      },
      ...Array.from({ length: 5 }, (_, idx) => ({
        kind: "runner-queue-wait",
        repository: "acme/api",
        runId: 1002 + idx,
        workflow: "pr-require-checks",
        queueWaitMs: 15_000,
      })),
    ],
  });
  assert.equal(transientReport.runnerQueueWait?.sampleCount, 6);
  assert.equal(transientReport.runnerQueueWait?.breachCount, 1);
  assert.equal(transientReport.runnerQueueWait?.sustained, false);
  assert.equal(
    transientReport.bottlenecks.some((b) => b.id === "kpi-runner-queue-wait"),
    false,
  );
  assert.equal(transientReport.kpiRollup.perfBudget.budgetBreaches, 0);

  const sustainedReport = analyzeBottlenecks({
    observedAt: "2026-12-09T12:00:00Z",
    events: [
      {
        kind: "runner-queue-wait",
        repository: "acme/api",
        runId: 2001,
        name: "PR Require Checks",
        queueWaitMs: 420_000,
        url: "https://github.com/acme/api/actions/runs/2001",
      },
      {
        kind: "runner-queue-wait",
        repository: "acme/api",
        runId: 2002,
        name: "PR Require Checks",
        queueWaitMs: 600_000,
        url: "https://github.com/acme/api/actions/runs/2002",
      },
      {
        kind: "runner-queue-wait",
        repository: "acme/api",
        runId: 2003,
        name: "PR Require Checks",
        queueWaitMs: 20_000,
      },
    ],
    mainRedDurationMs: 1_500_000,
    mainRedByRepo: [
      {
        repository: "acme/web",
        durationMs: 300_000,
        intervals: [
          {
            startAt: "2026-12-08T10:00:00.000Z",
            endAt: "2026-12-08T10:05:00.000Z",
            durationMs: 300_000,
          },
        ],
      },
      {
        repository: "acme/api",
        durationMs: 1_200_000,
        intervals: [
          {
            startAt: "2026-12-08T08:00:00.000Z",
            endAt: "2026-12-08T08:20:00.000Z",
            durationMs: 1_200_000,
          },
        ],
      },
    ],
  });

  assert.equal(sustainedReport.runnerQueueWait?.sustained, true);
  assert.equal(sustainedReport.runnerQueueWait?.breachCount, 2);
  const queueFinding = sustainedReport.bottlenecks.find(
    (b) => b.id === "kpi-runner-queue-wait",
  );
  assert.ok(queueFinding);
  assert.equal(queueFinding.category, "runner-queue-wait");
  assert.equal(queueFinding.repository, "acme/api");
  assert.equal(queueFinding.topOffenders?.[0]?.durationMs, 600_000);

  assert.equal(sustainedReport.mainRedDurationMs, 1_500_000);
  assert.equal(sustainedReport.mainRedByRepo?.[0]?.repository, "acme/api");
  assert.equal(sustainedReport.mainRedByRepo?.[1]?.repository, "acme/web");
  const mainRedFinding = sustainedReport.bottlenecks.find(
    (b) => b.id === "kpi-main-red",
  );
  assert.ok(mainRedFinding);
  assert.match(mainRedFinding.summary, /acme\/api 20\.0m/u);
});
