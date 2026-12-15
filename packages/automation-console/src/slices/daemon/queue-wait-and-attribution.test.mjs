import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeBottlenecks } from "../bottlenecks/index.mjs";
import {
  buildMainBranchCoverageEvent,
  computeMainRedBreakdown,
  createGitHubEtagClient,
  extractMainBranchCiEvents,
  extractQueueWaitMs,
  fetchRepoSnapshot,
  mapClosedPrsToEvents,
  mapWorkflowRunsToEvents,
} from "./index.mjs";

test("computeMainRedBreakdown attributes per-repo durations and merged intervals sorted descending and fails closed on incomplete coverage", () => {
  const observedAt = "2026-12-09T12:00:00Z";
  const events = [
    ...extractMainBranchCiEvents(
      [
        {
          id: 101,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "failure",
          updated_at: "2026-12-08T10:00:00Z",
        },
        {
          id: 102,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-08T10:10:00Z",
        },
      ],
      "acme/alpha",
      "main",
      observedAt,
    ),
    ...extractMainBranchCiEvents(
      [
        {
          id: 201,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "failure",
          updated_at: "2026-12-08T08:00:00Z",
        },
        {
          id: 202,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-08T08:20:00Z",
        },
        {
          id: 203,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "timed_out",
          updated_at: "2026-12-08T09:00:00Z",
        },
        {
          id: 204,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-08T09:10:00Z",
        },
      ],
      "acme/beta",
      "main",
      observedAt,
    ),
    ...extractMainBranchCiEvents(
      [
        {
          id: 301,
          path: ".github/workflows/pr-require-checks.yml",
          head_branch: "main",
          event: "push",
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-08T11:00:00Z",
        },
      ],
      "acme/green",
      "main",
      observedAt,
    ),
  ];

  const breakdown = computeMainRedBreakdown(events, observedAt);
  assert.equal(breakdown.mainRedDurationMs, 2_400_000);
  assert.equal(breakdown.mainRedByRepo.length, 2);
  assert.equal(breakdown.mainRedByRepo[0]?.repository, "acme/beta");
  assert.equal(breakdown.mainRedByRepo[0]?.durationMs, 1_800_000);
  assert.equal(breakdown.mainRedByRepo[0]?.currentlyRed, false);
  assert.equal(
    breakdown.mainRedByRepo[0]?.rollsOffAt,
    "2026-12-15T09:10:00.000Z",
  );
  assert.equal(
    breakdown.mainRedByRepo[0]?.nextRollOffAt,
    "2026-12-15T08:20:00.000Z",
  );
  assert.equal(breakdown.mainRedByRepo[0]?.intervals.length, 2);
  assert.deepEqual(breakdown.mainRedByRepo[0]?.intervals[0], {
    startAt: "2026-12-08T08:00:00.000Z",
    endAt: "2026-12-08T08:20:00.000Z",
    durationMs: 1_200_000,
  });
  assert.equal(breakdown.mainRedByRepo[1]?.repository, "acme/alpha");
  assert.equal(breakdown.mainRedByRepo[1]?.durationMs, 600_000);
  assert.equal(breakdown.mainRedByRepo[1]?.intervals.length, 1);

  const incomplete = computeMainRedBreakdown(
    [
      ...events,
      buildMainBranchCoverageEvent("acme/beta", "main", false, observedAt),
    ],
    observedAt,
  );
  assert.equal(incomplete.mainRedDurationMs, null);
  assert.deepEqual(incomplete.mainRedByRepo, []);
});

test("extractQueueWaitMs and mapWorkflowRunsToEvents separate runner queue wait from job execution time", () => {
  assert.equal(
    extractQueueWaitMs({
      created_at: "2026-12-09T10:00:00Z",
      run_started_at: "2026-12-09T10:08:00Z",
    }),
    480_000,
  );
  assert.equal(
    extractQueueWaitMs({
      created_at: "2026-12-09T10:05:00Z",
      run_started_at: "2026-12-09T10:04:00Z",
    }),
    0,
  );
  assert.equal(
    extractQueueWaitMs({
      created_at: "2026-12-09T10:00:00Z",
      run_started_at: null,
    }),
    null,
  );

  const events = mapWorkflowRunsToEvents(
    [
      {
        id: 7001,
        name: "PR Require Checks",
        path: ".github/workflows/pr-require-checks.yml",
        html_url: "https://github.com/acme/api/actions/runs/7001",
        status: "completed",
        conclusion: "success",
        event: "pull_request",
        created_at: "2026-12-09T10:00:00Z",
        run_started_at: "2026-12-09T10:08:00Z",
        updated_at: "2026-12-09T10:09:30Z",
      },
      {
        id: 7002,
        name: "PR Require Checks",
        path: ".github/workflows/pr-require-checks.yml",
        html_url: "https://github.com/acme/api/actions/runs/7002",
        status: "completed",
        conclusion: "success",
        event: "pull_request",
        created_at: "2026-12-09T10:10:00Z",
        run_started_at: "2026-12-09T10:17:00Z",
        updated_at: "2026-12-09T10:19:00Z",
      },
    ],
    "acme/api",
    new Set(),
    new Set(),
    "2026-12-09T10:30:00Z",
  );

  const perfEvents = events.filter((e) => e.kind === "perf-check");
  assert.equal(perfEvents.length, 2);
  assert.equal(perfEvents[0]?.durationMs, 90_000);
  assert.equal(perfEvents[0]?.execDurationMs, 90_000);
  assert.equal(perfEvents[0]?.queueWaitMs, 480_000);

  const queueEvents = events.filter((e) => e.kind === "runner-queue-wait");
  assert.equal(queueEvents.length, 2);
  assert.equal(queueEvents[0]?.queueWaitMs, 480_000);
  assert.equal(queueEvents[1]?.queueWaitMs, 420_000);

  const report = analyzeBottlenecks({
    events,
    observedAt: "2026-12-09T10:30:00Z",
  });
  assert.equal(report.kpiRollup.perfBudget.checksCount, 2);
  assert.equal(report.kpiRollup.perfBudget.budgetBreaches, 0);
  assert.equal(report.runnerQueueWait?.sampleCount, 2);
  assert.equal(report.runnerQueueWait?.breachCount, 2);
  assert.equal(report.runnerQueueWait?.sustained, true);
  assert.ok(
    report.bottlenecks.some((b) => b.id === "kpi-runner-queue-wait"),
    "expected kpi-runner-queue-wait bottleneck for sustained >5m queue wait",
  );
  assert.equal(
    report.bottlenecks.some((b) => b.id === "kpi-perf-budget"),
    false,
    "runner queue wait must not trigger perf-budget execution breaches",
  );
});

test("mapClosedPrsToEvents classifies lane-eligible autonomous, lane-eligible manual, and human-authored PRs", () => {
  const events = mapClosedPrsToEvents(
    [
      {
        number: 1,
        title: "feat: automated fix",
        created_at: "2026-12-09T09:00:00Z",
        merged_at: "2026-12-09T09:10:00Z",
        head: { ref: "automation/issue-1" },
        user: { type: "Bot", login: "automation-bot[bot]" },
        labels: [],
      },
      {
        number: 2,
        title: "feat: escalated automation PR",
        created_at: "2026-12-09T09:00:00Z",
        merged_at: "2026-12-09T09:20:00Z",
        head: { ref: "automation/issue-2" },
        user: { type: "Bot", login: "automation-bot[bot]" },
        labels: [{ name: "needs-human" }],
      },
      {
        number: 3,
        title: "feat: human feature",
        created_at: "2026-12-09T09:00:00Z",
        merged_at: "2026-12-09T09:30:00Z",
        head: { ref: "feat/manual-work" },
        user: { type: "User", login: "owner" },
        labels: [],
      },
      {
        number: 4,
        title: "feat: human override label",
        created_at: "2026-12-09T09:00:00Z",
        merged_at: "2026-12-09T09:40:00Z",
        head: { ref: "automation/issue-4" },
        user: { type: "User", login: "owner" },
        labels: [{ name: "human-authored" }],
      },
    ],
    "acme/api",
  );

  const merges = events.filter((e) => e.kind === "pr-merge");
  assert.equal(merges.length, 4);
  assert.deepEqual(
    merges.map((m) => [
      m.prNumber,
      m.laneEligible,
      m.humanAuthored,
      m.autonomous,
      Boolean(m.manualIntervention),
    ]),
    [
      [1, true, false, true, false],
      [2, true, false, false, true],
      [3, false, true, false, false],
      [4, false, true, false, false],
    ],
  );
});

test("fetchRepoSnapshot parses unattended-merge demotion issues and bottlenecks surfaces demotion, draft pr-age downgrade, and synthesized run URLs", async () => {
  const client = createGitHubEtagClient({
    token: "tok",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 21683,
                      title:
                        "Restore unattended merging after revert of #21665",
                      url: "https://github.com/acme/plugins/issues/21683",
                      createdAt: "2026-12-11T23:21:10Z",
                      body: "<!-- babysit-merge-demotion sha=021e4fb57e40e36b740ef1471e32f487bdecfa88 signal=revert -->\n\nDetails...",
                      issueFieldValues: { nodes: [] },
                    },
                  ],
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
    client,
    { owner: "acme", repo: "plugins" },
    "2026-12-12T12:00:00Z",
  );
  assert.equal(snap.unattendedMergeDemotions?.length, 1);
  assert.equal(snap.unattendedMergeDemotions?.[0]?.number, 21683);
  assert.equal(snap.unattendedMergeDemotions?.[0]?.signal, "revert");
  assert.equal(snap.unattendedMergeDemotions?.[0]?.sha, "021e4fb57e40");

  const report = analyzeBottlenecks({
    observedAt: "2026-12-12T12:00:00Z",
    repoSnapshots: [
      {
        ...snap,
        prTimestamps: [{ number: 12, createdAt: "2026-12-05T12:00:00Z" }],
        prs: [
          {
            number: 12,
            headSha: "b".repeat(40),
            baseRef: "main",
            state: "OPEN",
            isDraft: true,
            mergeable: "MERGEABLE",
            reviewDecision: "APPROVED",
            checks: [],
            unresolvedThreads: [],
            hadPreviousPassingCi: false,
            ownerGatePending: false,
          },
        ],
      },
    ],
    events: [
      {
        kind: "lane-outcome",
        repository: "acme/plugins",
        lane: "eval-browser-dispatch",
        stage: "evals",
        outcome: "success",
        runId: 48642334702,
        durationMs: 1_200_000,
      },
    ],
  });

  const demotionFinding = report.bottlenecks.find(
    (b) => b.id === "unattended-merge-demoted-acme/plugins",
  );
  assert.ok(demotionFinding);
  assert.equal(demotionFinding.severity, "medium");
  assert.match(demotionFinding.summary, /#21683 \[revert\]/u);

  const draftAgeFinding = report.bottlenecks.find(
    (b) => b.id === "pr-age-acme/plugins-12",
  );
  assert.equal(draftAgeFinding?.severity, "low");
  assert.match(draftAgeFinding?.summary ?? "", /\(draft\)/u);

  const perfFinding = report.bottlenecks.find(
    (b) => b.id === "kpi-perf-budget",
  );
  assert.equal(
    perfFinding?.topOffenders?.[0]?.url,
    "https://github.com/acme/plugins/actions/runs/48642334702",
  );
});
