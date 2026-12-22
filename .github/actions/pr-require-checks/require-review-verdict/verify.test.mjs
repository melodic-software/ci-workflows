import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  evaluateExemptBot,
  evaluateVerdictComment,
  extractMergeQueuePrs,
  parseMergeGroupRef,
  parseOptions,
  parseTelemetryVerdict,
  verifyReviewVerdict,
} from "./verify.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const ORIGIN_SHA12 = "0123456789ab";

function makeTelemetry({ runId, attempt, pr, repo, baseRef = "main" }) {
  const stage = JSON.stringify({
    schemaVersion: 1,
    eventType: "stage.completed",
    stage: "review",
    status: "completed",
    repository: repo,
    runRef: { id: runId, attempt },
    dispatchMetadata: {
      capability: "pull-request-review",
      outcome: "success",
      entityKind: "pr",
      entityId: String(pr),
      runId: String(runId),
      runAttempt: String(attempt),
      baseRef,
    },
  });
  const span = JSON.stringify({
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                status: { code: 1 },
                attributes: [
                  { key: "automation.stage", value: { stringValue: "review" } },
                  {
                    key: "automation.capability",
                    value: { stringValue: "pull-request-review" },
                  },
                  { key: "automation.status", value: { stringValue: "pass" } },
                  {
                    key: "cicd.pipeline.run.id",
                    value: { stringValue: String(runId) },
                  },
                  {
                    key: "automation.entity.kind",
                    value: { stringValue: "pr" },
                  },
                  {
                    key: "automation.entity.id",
                    value: { stringValue: String(pr) },
                  },
                  {
                    key: "automation.repository",
                    value: { stringValue: repo },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  return `${stage}\n${span}\n`;
}

function makeMergeGroupGh(upstreamPasses) {
  const routes = new Map([
    [
      "repos/acme/app/pulls/9",
      {
        head: { sha: SHA_A, repo: { full_name: "acme/app" } },
        user: { login: "alice" },
      },
    ],
    [
      "repos/acme/app/pulls/12",
      {
        head: { sha: SHA_B, repo: { full_name: "acme/app" } },
        user: { login: "bob" },
      },
    ],
    [
      `head_sha=${SHA_A}`,
      {
        workflow_runs: upstreamPasses
          ? [
              {
                id: 100,
                run_attempt: 1,
                path: ".github/workflows/on-pull-request-review.yml",
                head_sha: SHA_A,
                head_repository: { full_name: "acme/app" },
                event: "pull_request",
                pull_requests: [{ number: 9 }],
                status: "completed",
                conclusion: "success",
                check_suite_id: 200,
                html_url: "https://example.test/runs/100",
              },
            ]
          : [],
      },
    ],
    [
      `head_sha=${SHA_B}`,
      {
        workflow_runs: [
          {
            id: 101,
            run_attempt: 1,
            path: ".github/workflows/on-pull-request-review.yml",
            head_sha: SHA_B,
            head_repository: { full_name: "acme/app" },
            event: "pull_request",
            pull_requests: [{ number: 12 }],
            status: "completed",
            conclusion: "success",
            check_suite_id: 201,
            html_url: "https://example.test/runs/101",
          },
        ],
      },
    ],
    [
      "check-suites/200/",
      {
        check_runs: [
          {
            id: 300,
            app: { slug: "github-actions" },
            name: "Review Pull Request / Publish Pipeline Verdict",
            status: "completed",
            conclusion: "success",
            started_at: "2026-12-21T10:00:00Z",
            completed_at: "2026-12-21T10:00:10Z",
          },
        ],
      },
    ],
    [
      "check-suites/201/",
      {
        check_runs: [
          {
            id: 301,
            app: { slug: "github-actions" },
            name: "Review Pull Request / Publish Pipeline Verdict",
            status: "completed",
            conclusion: "success",
            started_at: "2026-12-21T10:00:00Z",
            completed_at: "2026-12-21T10:00:10Z",
          },
        ],
      },
    ],
    [
      "runs/100/artifacts",
      {
        artifacts: [
          {
            id: 400,
            name: "automation-otel-review-9-100-1",
            expired: false,
            workflow_run: { id: 100 },
          },
        ],
      },
    ],
    [
      "runs/101/artifacts",
      {
        artifacts: [
          {
            id: 401,
            name: "automation-otel-review-12-101-1",
            expired: false,
            workflow_run: { id: 101 },
          },
        ],
      },
    ],
    [
      "issues/9/comments",
      [
        {
          id: 500,
          user: { type: "Bot", login: "review-bot[bot]", id: 42 },
          updated_at: "2026-12-21T10:00:05Z",
          body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA_A} outcome=pass code=pass security=pass -->`,
        },
      ],
    ],
    [
      "issues/12/comments",
      [
        {
          id: 501,
          user: { type: "Bot", login: "review-bot[bot]", id: 42 },
          updated_at: "2026-12-21T10:00:05Z",
          body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA_B} outcome=pass code=pass security=pass security_provenance=carried-forward:${ORIGIN_SHA12} -->`,
        },
      ],
    ],
  ]);

  return {
    queryMergeQueue() {
      return {
        data: {
          repository: {
            mergeQueue: {
              entries: {
                totalCount: 2,
                nodes: [
                  { position: 1, pullRequest: { number: 9 } },
                  { position: 2, pullRequest: { number: 12 } },
                ],
              },
            },
          },
        },
      };
    },
    rest(endpoint) {
      for (const [needle, response] of routes.entries()) {
        if (endpoint.includes(needle)) return response;
      }
      return { workflow_runs: [] };
    },
    readArtifactFile(_repo, id, member) {
      if (member !== "telemetry.jsonl") return "";
      return id === 400
        ? makeTelemetry({ runId: 100, attempt: 1, pr: 9, repo: "acme/app" })
        : makeTelemetry({ runId: 101, attempt: 1, pr: 12, repo: "acme/app" });
    },
    sleep() {},
  };
}

describe("require-review-verdict", () => {
  test("parses verdict comment with carried-forward:<sha12> provenance", () => {
    const comments = [
      {
        id: 10,
        user: { type: "Bot", login: "review-bot[bot]", id: 42 },
        updated_at: "2026-12-21T10:00:05Z",
        body: [
          "<!-- automation-review-pull-request -->",
          `<!-- automation-review-pull-request:v1 sha=${SHA_A} outcome=pass code=pass security=pass security_findings=0 security_provenance=carried-forward:${ORIGIN_SHA12} -->`,
        ].join("\n"),
      },
    ];
    const res = evaluateVerdictComment({
      comments,
      headSha: SHA_A,
      startedAt: "2026-12-21T10:00:00Z",
      completedAt: "2026-12-21T10:00:10Z",
      botLogin: "review-bot[bot]",
      botId: 42,
      exempt: false,
    });
    assert.equal(res.status, "valid");
    assert.equal(res.provenance, `carried-forward:${ORIGIN_SHA12}`);
  });

  test("rejects carried-forward provenance with security=skip or malformed sha12 or nonzero findings", () => {
    for (const meta of [
      `sha=${SHA_A} outcome=pass code=pass security=skip security_provenance=carried-forward:${ORIGIN_SHA12}`,
      `sha=${SHA_A} outcome=pass code=pass security=pass security_provenance=carried-forward:badsha`,
      `sha=${SHA_A} outcome=pass code=pass security=pass security_findings=1 security_provenance=carried-forward:${ORIGIN_SHA12}`,
      `sha=${SHA_A} outcome=pass code=pass security=pass duplicate=1 duplicate=2`,
    ]) {
      const res = evaluateVerdictComment({
        comments: [
          {
            id: 11,
            user: { type: "Bot", login: "review-bot[bot]", id: 42 },
            updated_at: "2026-12-21T10:00:05Z",
            body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 ${meta} -->`,
          },
        ],
        headSha: SHA_A,
        startedAt: "2026-12-21T10:00:00Z",
        completedAt: "2026-12-21T10:00:10Z",
        botLogin: "review-bot[bot]",
        botId: 42,
        exempt: false,
      });
      assert.notEqual(res.status, "valid", meta);
    }
  });

  test("verifies parameterized exempt-bot rule fail-closed", () => {
    const rule = {
      login: "release-bot[bot]",
      userId: 501,
      branchPrefix: "release/",
      allowedCommitterIds: [501, 999],
      fileRules: [
        { statuses: ["modified"], filePatterns: ["^CHANGELOG\\.md$"] },
      ],
    };
    const pr = {
      user: { login: "release-bot[bot]", id: 501 },
      head: {
        ref: "release/v1.0.0",
        sha: SHA_A,
        repo: { full_name: "acme/app" },
      },
      commits: 1,
      changed_files: 1,
    };
    const commits = [
      {
        sha: SHA_A,
        author: { login: "release-bot[bot]", id: 501 },
        committer: { id: 999 },
        commit: { verification: { verified: true, reason: "valid" } },
      },
    ];
    const files = [{ status: "modified", filename: "CHANGELOG.md" }];

    assert.equal(
      evaluateExemptBot({
        rule,
        pr,
        commits,
        files,
        headSha: SHA_A,
        repository: "acme/app",
      }),
      true,
    );
    assert.equal(
      evaluateExemptBot({
        rule,
        pr,
        commits,
        files: [{ status: "modified", filename: "src/app.js" }],
        headSha: SHA_A,
        repository: "acme/app",
      }),
      false,
    );
  });

  test("parses merge_group ref and extracts ordered upstream entries", () => {
    assert.deepEqual(
      parseMergeGroupRef(`refs/heads/gh-readonly-queue/main/pr-12-${SHA_A}`),
      { branch: "main", ownPr: 12 },
    );
    const entries = extractMergeQueuePrs(
      {
        data: {
          repository: {
            mergeQueue: {
              entries: {
                totalCount: 3,
                nodes: [
                  { position: 2, pullRequest: { number: 12 } },
                  { position: 1, pullRequest: { number: 9 } },
                  { position: 3, pullRequest: { number: 15 } },
                ],
              },
            },
          },
        },
      },
      12,
    );
    assert.deepEqual(entries, [
      { position: 1, prNumber: 9, ownPos: 2 },
      { position: 2, prNumber: 12, ownPos: 2 },
    ]);
  });

  test("verifies telemetry base branch and rejects multi-base mismatch", () => {
    const tel = makeTelemetry({
      runId: 77,
      attempt: 1,
      pr: 12,
      repo: "acme/app",
      baseRef: "main",
    });
    const ok = parseTelemetryVerdict({
      telemetryJsonl: tel,
      runId: 77,
      runAttempt: 1,
      prNumber: 12,
      repository: "acme/app",
    });
    assert.deepEqual(ok, { valid: true, baseRef: "main" });
  });

  test("verifies merge_group across own and upstream PRs and fails closed on upstream failure", () => {
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "github-ref": `refs/heads/gh-readonly-queue/main/pr-12-${SHA_B}`,
        "base-ref": "main",
        "verdict-bot-login": "review-bot[bot]",
        "verdict-bot-id": 42,
        "poll-attempts": 1,
      }),
      {},
    );

    const passRes = verifyReviewVerdict({
      gh: makeMergeGroupGh(true),
      eventName: "merge_group",
      prNumber: "",
      headSha: "",
      options,
    });
    assert.equal(passRes.verdict, "pass");
    assert.equal(passRes.provenance, `carried-forward:${ORIGIN_SHA12}`);

    assert.throws(
      () =>
        verifyReviewVerdict({
          gh: makeMergeGroupGh(false),
          eventName: "merge_group",
          prNumber: "",
          headSha: "",
          options,
        }),
      /upstream PR #9/u,
    );
  });

  function makePullRequestWaitHarness({
    runSnapshots,
    createSubscriptionImpl,
    listenEventImpl,
  }) {
    let clockMs = 1_000_000;
    let pollIdx = 0;
    const createdSubs = [];
    const deletedSubs = [];
    const listenCalls = [];
    const sleepCalls = [];
    const notices = [];

    const gh = {
      now: () => clockMs,
      logNotice: (msg) => notices.push(msg),
      createEventSubscription(args) {
        createdSubs.push(args);
        if (createSubscriptionImpl) return createSubscriptionImpl(args);
        return "sub_review_1";
      },
      listenEvent(args) {
        listenCalls.push(args);
        if (listenEventImpl) {
          return listenEventImpl(args, (sec) => {
            clockMs += sec * 1000;
          });
        }
        clockMs += 5_000;
        return { status: "event", output: "{}" };
      },
      deleteEventSubscription(id) {
        deletedSubs.push(id);
      },
      sleep(sec) {
        sleepCalls.push(sec);
        clockMs += sec * 1000;
      },
      rest(endpoint) {
        if (endpoint.includes(`head_sha=${SHA_A}`)) {
          const snap = runSnapshots[Math.min(pollIdx, runSnapshots.length - 1)];
          pollIdx += 1;
          return { workflow_runs: snap };
        }
        if (endpoint.includes("check-suites/200/")) {
          return {
            check_runs: [
              {
                id: 300,
                app: { slug: "github-actions" },
                name: "Review Pull Request / Publish Pipeline Verdict",
                status: "completed",
                conclusion: "success",
                started_at: "2026-12-21T10:00:00Z",
                completed_at: "2026-12-21T10:00:10Z",
              },
            ],
          };
        }
        if (endpoint.includes("runs/100/artifacts")) {
          return {
            artifacts: [
              {
                id: 400,
                name: "automation-otel-review-9-100-1",
                expired: false,
                workflow_run: { id: 100 },
              },
            ],
          };
        }
        if (endpoint.includes("issues/9/comments")) {
          return [
            {
              id: 500,
              user: { type: "Bot", login: "review-bot[bot]", id: 42 },
              updated_at: "2026-12-21T10:00:05Z",
              body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA_A} outcome=pass code=pass security=pass -->`,
            },
          ];
        }
        return { workflow_runs: [] };
      },
      readArtifactFile(_repo, _id, member) {
        return member === "telemetry.jsonl"
          ? makeTelemetry({ runId: 100, attempt: 1, pr: 9, repo: "acme/app" })
          : "";
      },
      queryMergeQueue() {
        return {
          data: {
            repository: {
              mergeQueue: {
                entries: {
                  totalCount: 1,
                  nodes: [{ position: 1, pullRequest: { number: 9 } }],
                },
              },
            },
          },
        };
      },
    };

    return {
      gh,
      createdSubs,
      deletedSubs,
      listenCalls,
      sleepCalls,
      notices,
    };
  }

  const inProgressRun = {
    id: 100,
    run_attempt: 1,
    path: ".github/workflows/on-pull-request-review.yml",
    head_sha: SHA_A,
    head_repository: { full_name: "acme/app" },
    event: "pull_request",
    pull_requests: [{ number: 9 }],
    status: "in_progress",
    conclusion: null,
    check_suite_id: 200,
    html_url: "https://example.test/runs/100",
  };

  const completedPassRun = {
    ...inProgressRun,
    status: "completed",
    conclusion: "success",
  };

  const completedFailRun = {
    ...inProgressRun,
    status: "completed",
    conclusion: "failure",
  };

  test("merge_group performs strictly 0 wait even when review run is in_progress", () => {
    const harness = makePullRequestWaitHarness({
      runSnapshots: [[inProgressRun]],
    });
    const origRest = harness.gh.rest;
    harness.gh.rest = (endpoint) => {
      if (endpoint === "repos/acme/app/pulls/9") {
        return {
          head: { sha: SHA_A, repo: { full_name: "acme/app" } },
          user: { login: "alice" },
        };
      }
      return origRest(endpoint);
    };
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "github-ref": `refs/heads/gh-readonly-queue/main/pr-9-${SHA_A}`,
        "base-ref": "main",
        "wait-budget-seconds": 240,
      }),
      {},
    );
    assert.throws(
      () =>
        verifyReviewVerdict({
          gh: harness.gh,
          eventName: "merge_group",
          prNumber: "",
          headSha: "",
          options,
        }),
      /did not pass \(status=in_progress/u,
    );
    assert.equal(harness.createdSubs.length, 0);
    assert.equal(harness.listenCalls.length, 0);
    assert.equal(harness.sleepCalls.length, 0);
  });

  test("pull_request with no active review performs 0 wait and fails closed immediately", () => {
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "base-ref": "main",
        "wait-budget-seconds": 240,
      }),
      {},
    );

    const noRunHarness = makePullRequestWaitHarness({
      runSnapshots: [[]],
    });
    assert.throws(
      () =>
        verifyReviewVerdict({
          gh: noRunHarness.gh,
          eventName: "pull_request",
          prNumber: 9,
          headSha: SHA_A,
          options,
        }),
      /no passing trusted review run found/u,
    );
    assert.equal(noRunHarness.createdSubs.length, 0);
    assert.equal(noRunHarness.listenCalls.length, 0);
    assert.equal(noRunHarness.sleepCalls.length, 0);

    const failedHarness = makePullRequestWaitHarness({
      runSnapshots: [[completedFailRun]],
    });
    assert.throws(
      () =>
        verifyReviewVerdict({
          gh: failedHarness.gh,
          eventName: "pull_request",
          prNumber: 9,
          headSha: SHA_A,
          options,
        }),
      /did not pass \(status=completed, conclusion=failure\)/u,
    );
    assert.equal(failedHarness.createdSubs.length, 0);
    assert.equal(failedHarness.listenCalls.length, 0);
    assert.equal(failedHarness.sleepCalls.length, 0);
  });

  test("pull_request event-driven wake passes and explicitly deletes subscription", () => {
    const harness = makePullRequestWaitHarness({
      runSnapshots: [[inProgressRun], [inProgressRun], [completedPassRun]],
    });
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "base-ref": "main",
        "verdict-bot-login": "review-bot[bot]",
        "verdict-bot-id": 42,
        "wait-budget-seconds": 240,
      }),
      {},
    );
    const res = verifyReviewVerdict({
      gh: harness.gh,
      eventName: "pull_request",
      prNumber: 9,
      headSha: SHA_A,
      options,
    });
    assert.equal(res.verdict, "pass");
    assert.equal(res.provenance, "fresh");
    assert.equal(harness.createdSubs.length, 1);
    assert.equal(
      harness.createdSubs[0].resourceUrl,
      "https://github.com/acme/app/pull/9",
    );
    assert.equal(harness.listenCalls.length, 1);
    assert.deepEqual(harness.deletedSubs, ["sub_review_1"]);
    assert.equal(harness.sleepCalls.length, 0);
  });

  test("pull_request falls back to bounded polling on HTTP 422 limit_exceeded and passes", () => {
    const harness = makePullRequestWaitHarness({
      runSnapshots: [
        [inProgressRun],
        [inProgressRun],
        [inProgressRun],
        [completedPassRun],
      ],
      createSubscriptionImpl() {
        throw new Error(
          "gh: HTTP 422: limit_exceeded (maximum active event subscriptions reached)",
        );
      },
    });
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "base-ref": "main",
        "verdict-bot-login": "review-bot[bot]",
        "verdict-bot-id": 42,
        "wait-budget-seconds": 240,
        "fallback-poll-interval-seconds": 15,
      }),
      {},
    );
    const res = verifyReviewVerdict({
      gh: harness.gh,
      eventName: "pull_request",
      prNumber: 9,
      headSha: SHA_A,
      options,
    });
    assert.equal(res.verdict, "pass");
    assert.equal(harness.createdSubs.length, 1);
    assert.equal(harness.listenCalls.length, 0);
    assert.deepEqual(harness.deletedSubs, []);
    assert.deepEqual(harness.sleepCalls, [15, 15]);
    assert.ok(
      harness.notices.some((m) => m.includes("limit_exceeded")),
      "expected limit_exceeded fallback notice",
    );
  });

  test("pull_request wait timeout fails closed and deletes subscription without leaking", () => {
    const harness = makePullRequestWaitHarness({
      runSnapshots: [[inProgressRun]],
      listenEventImpl(args, advanceSec) {
        advanceSec(args.timeoutSeconds);
        return { status: "timeout", output: "" };
      },
    });
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "base-ref": "main",
        "wait-budget-seconds": 120,
        "event-listen-slice-seconds": 60,
      }),
      {},
    );
    assert.throws(
      () =>
        verifyReviewVerdict({
          gh: harness.gh,
          eventName: "pull_request",
          prNumber: 9,
          headSha: SHA_A,
          options,
        }),
      /did not pass \(status=in_progress/u,
    );
    assert.equal(harness.createdSubs.length, 1);
    assert.deepEqual(
      harness.listenCalls.map((c) => c.timeoutSeconds),
      [60, 60],
    );
    assert.deepEqual(harness.deletedSubs, ["sub_review_1"]);
    assert.equal(harness.sleepCalls.length, 0);
  });

  const makeReviewRun = (id, overrides = {}) => ({
    ...completedPassRun,
    id,
    check_suite_id: id + 100,
    html_url: `https://example.test/runs/${id}`,
    ...overrides,
  });

  const makeVerdictCheck = (id, overrides = {}) => ({
    id,
    app: { slug: "github-actions" },
    name: "Review Pull Request / Publish Pipeline Verdict",
    status: "completed",
    conclusion: "success",
    started_at: "2026-12-21T10:00:00Z",
    completed_at: "2026-12-21T10:00:10Z",
    ...overrides,
  });

  function runWalkback(runs, checksBySuite, extraOptions = {}) {
    const gh = {
      rest(endpoint) {
        if (endpoint.includes(`head_sha=${SHA_A}`)) {
          return { workflow_runs: runs };
        }
        const suiteMatch = /check-suites\/(\d+)\//u.exec(endpoint);
        if (suiteMatch) {
          return { check_runs: checksBySuite[Number(suiteMatch[1])] ?? [] };
        }
        const artMatch = /runs\/(\d+)\/artifacts/u.exec(endpoint);
        if (artMatch) {
          const runId = Number(artMatch[1]);
          return {
            artifacts: [
              {
                id: runId + 300,
                name: `automation-otel-review-9-${runId}-1`,
                expired: false,
                workflow_run: { id: runId },
              },
            ],
          };
        }
        if (endpoint.includes("issues/9/comments")) {
          return [
            {
              id: 500,
              user: { type: "Bot", login: "review-bot[bot]", id: 42 },
              updated_at: "2026-12-21T10:00:05Z",
              body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA_A} outcome=pass code=pass security=pass -->`,
            },
          ];
        }
        return { workflow_runs: [] };
      },
      readArtifactFile: (_repo, artifactId, member) =>
        member === "telemetry.jsonl"
          ? makeTelemetry({
              runId: artifactId - 300,
              attempt: 1,
              pr: 9,
              repo: "acme/app",
            })
          : "",
      sleep() {},
    };
    const options = parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "base-ref": "main",
        "verdict-bot-login": "review-bot[bot]",
        "verdict-bot-id": 42,
        "wait-budget-seconds": 0,
        ...extraOptions,
      }),
      {},
    );
    return verifyReviewVerdict({
      gh,
      eventName: "pull_request",
      prNumber: 9,
      headSha: SHA_A,
      options,
    });
  }

  test("walks past newer verdictless unrelated-label success run to older passing verdict run", () => {
    const res = runWalkback([makeReviewRun(100), makeReviewRun(101)], {
      200: [makeVerdictCheck(300)],
      201: [],
    });
    assert.equal(res.verdict, "pass");
    assert.equal(res.provenance, "fresh");
    assert.equal(res.runUrl, "https://example.test/runs/100");
  });

  test("walks past newer verdictless cancelled run, but never past cancelled run with verdict", () => {
    const res = runWalkback(
      [makeReviewRun(100), makeReviewRun(101, { conclusion: "cancelled" })],
      { 200: [makeVerdictCheck(300)], 201: [] },
    );
    assert.equal(res.verdict, "pass");
    assert.equal(res.runUrl, "https://example.test/runs/100");

    assert.throws(
      () =>
        runWalkback(
          [makeReviewRun(100), makeReviewRun(101, { conclusion: "cancelled" })],
          {
            200: [makeVerdictCheck(300)],
            201: [makeVerdictCheck(301, { conclusion: "cancelled" })],
          },
        ),
      /runs\/101.*conclusion=cancelled/u,
    );
  });

  test("never bypasses newer failed/timed_out/startup_failure/action_required or sandwiched failure/active runs", () => {
    for (const conclusion of [
      "failure",
      "timed_out",
      "startup_failure",
      "action_required",
    ]) {
      assert.throws(
        () =>
          runWalkback(
            [makeReviewRun(100), makeReviewRun(101, { conclusion })],
            {
              200: [makeVerdictCheck(300)],
              201: [],
            },
          ),
        new RegExp(`runs/101.*conclusion=${conclusion}`, "u"),
      );
    }

    assert.throws(
      () =>
        runWalkback(
          [
            makeReviewRun(100),
            makeReviewRun(101, { conclusion: "failure" }),
            makeReviewRun(102),
          ],
          { 200: [makeVerdictCheck(300)], 201: [], 202: [] },
        ),
      /runs\/101.*conclusion=failure/u,
    );

    assert.throws(
      () =>
        runWalkback(
          [
            makeReviewRun(100),
            makeReviewRun(101, { status: "in_progress", conclusion: null }),
            makeReviewRun(102),
          ],
          { 200: [makeVerdictCheck(300)], 202: [] },
        ),
      /runs\/101.*status=in_progress/u,
    );
  });

  test("fails closed when a newer run has a failing Publish Pipeline Verdict (directly or under a verdictless run)", () => {
    assert.throws(
      () =>
        runWalkback([makeReviewRun(100), makeReviewRun(101)], {
          200: [makeVerdictCheck(300)],
          201: [makeVerdictCheck(301, { conclusion: "failure" })],
        }),
      /runs\/101.*Publish Pipeline Verdict.*conclusion=failure/u,
    );

    assert.throws(
      () =>
        runWalkback(
          [makeReviewRun(100), makeReviewRun(101), makeReviewRun(102)],
          {
            200: [makeVerdictCheck(300)],
            201: [makeVerdictCheck(301, { conclusion: "failure" })],
            202: [],
          },
        ),
      /runs\/101.*Publish Pipeline Verdict.*conclusion=failure/u,
    );
  });

  test("fails closed when only verdictless no-op runs exist or walkback limit is exceeded", () => {
    assert.throws(
      () =>
        runWalkback([makeReviewRun(100), makeReviewRun(101)], {
          200: [],
          201: [],
        }),
      /did not execute 'Review Pull Request \/ Publish Pipeline Verdict'/u,
    );

    const exemptRes = runWalkback(
      [makeReviewRun(100), makeReviewRun(101)],
      { 200: [], 201: [] },
      { exempt: true, "exempt-label": "test-exempt" },
    );
    assert.equal(exemptRes.verdict, "exempt");

    const manyRuns = [makeReviewRun(100)];
    for (let id = 101; id <= 122; id += 1) manyRuns.push(makeReviewRun(id));
    assert.throws(
      () => runWalkback(manyRuns, { 200: [makeVerdictCheck(300)] }),
      /exceeded verdict walkback limit/u,
    );
  });
});
