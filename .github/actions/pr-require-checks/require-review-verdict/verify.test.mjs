import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import {
  GATE_FAILURE,
  pullRequestAnswer,
  runGate,
  runGateScript,
  UNPROVEN_EXIT_ANSWERS,
} from "../../_review-verdict/merge-group-exit-fixture.mjs";
import {
  evaluateExemptBot,
  evaluateVerdictComment,
  extractMergeQueuePrs,
  main,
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

const passMeta = (sha) => `sha=${sha} outcome=pass code=pass security=pass`;

const makeReviewRun = (id, overrides = {}) => ({
  id,
  run_attempt: 1,
  path: ".github/workflows/on-pull-request-review.yml",
  head_sha: SHA_A,
  head_repository: { full_name: "acme/app" },
  event: "pull_request",
  pull_requests: [{ number: 9 }],
  status: "completed",
  conclusion: "success",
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

const makeVerdictArtifact = (runId, pr) => ({
  id: runId + 300,
  name: `automation-otel-review-${pr}-${runId}-1`,
  expired: false,
  workflow_run: { id: runId },
});

const makeVerdictComment = (id, meta) => ({
  id,
  user: { type: "Bot", login: "review-bot[bot]", id: 42 },
  updated_at: "2026-12-21T10:00:05Z",
  body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 ${meta} -->`,
});

const reviewOptions = (extra) =>
  parseOptions(JSON.stringify({ repository: "acme/app", "base-ref": "main", ...extra }), {});

const verifyPullRequest = (gh, options) =>
  verifyReviewVerdict({
    gh,
    eventName: "pull_request",
    prNumber: 9,
    headSha: SHA_A,
    options,
  });

function assertNoWait(harness) {
  assert.equal(harness.createdSubs.length, 0);
  assert.equal(harness.listenCalls.length, 0);
  assert.equal(harness.sleepCalls.length, 0);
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
        workflow_runs: upstreamPasses ? [makeReviewRun(100)] : [],
      },
    ],
    [
      `head_sha=${SHA_B}`,
      {
        workflow_runs: [
          makeReviewRun(101, {
            head_sha: SHA_B,
            pull_requests: [{ number: 12 }],
          }),
        ],
      },
    ],
    ["check-suites/200/", { check_runs: [makeVerdictCheck(300)] }],
    ["check-suites/201/", { check_runs: [makeVerdictCheck(301)] }],
    ["runs/100/artifacts", { artifacts: [makeVerdictArtifact(100, 9)] }],
    ["runs/101/artifacts", { artifacts: [makeVerdictArtifact(101, 12)] }],
    ["issues/9/comments", [makeVerdictComment(500, passMeta(SHA_A))]],
    [
      "issues/12/comments",
      [
        makeVerdictComment(
          501,
          `${passMeta(SHA_B)} security_provenance=carried-forward:${ORIGIN_SHA12}`,
        ),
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
      makeVerdictComment(
        10,
        `${passMeta(SHA_A)} security_findings=0 security_provenance=carried-forward:${ORIGIN_SHA12}`,
      ),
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
        comments: [makeVerdictComment(11, meta)],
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
      fileRules: [{ statuses: ["modified"], filePatterns: ["^CHANGELOG\\.md$"] }],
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
    assert.deepEqual(parseMergeGroupRef(`refs/heads/gh-readonly-queue/main/pr-12-${SHA_A}`), {
      branch: "main",
      ownPr: 12,
    });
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
    const telemetryFor = (baseRef) =>
      makeTelemetry({ runId: 77, attempt: 1, pr: 12, repo: "acme/app", baseRef });
    const parse = (telemetryJsonl) =>
      parseTelemetryVerdict({
        telemetryJsonl,
        runId: 77,
        runAttempt: 1,
        prNumber: 12,
        repository: "acme/app",
      });
    assert.deepEqual(parse(telemetryFor("main")), { valid: true, baseRef: "main" });
    assert.deepEqual(parse(telemetryFor("main") + telemetryFor("release")), {
      valid: true,
      baseRef: "~several",
    });
    const { gh } = makePullRequestWaitHarness({ runSnapshots: [[completedPassRun]] });
    assert.throws(
      () => verifyPullRequest(gh, reviewOptions({ "base-ref": "release" })),
      /reviewed base 'main' instead of 'release'/u,
    );
  });

  test("verifies merge_group across own and upstream PRs and fails closed on upstream failure", () => {
    const options = reviewOptions({
      "github-ref": `refs/heads/gh-readonly-queue/main/pr-12-${SHA_B}`,
      "verdict-bot-login": "review-bot[bot]",
      "verdict-bot-id": 42,
      "poll-attempts": 1,
    });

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

  describe("when the merge queue has no entry of its own pull request", () => {
    const SCRIPT = new URL("./verify.mjs", import.meta.url);
    const GATE_ENV = {
      EVENT_NAME: "merge_group",
      GITHUB_REF: `refs/heads/gh-readonly-queue/main/pr-12-${SHA_B}`,
      GITHUB_REPOSITORY: "acme/app",
    };
    const QUEUE_WITHOUT_OWN = {
      data: {
        repository: {
          mergeQueue: {
            entries: { totalCount: 1, nodes: [{ position: 1, pullRequest: { number: 15 } }] },
          },
        },
      },
    };
    const verifyWithAnswer = (t, answer) =>
      runGate(t, main, GATE_ENV, {
        queryMergeQueue: () => QUEUE_WITHOUT_OWN,
        queryPullRequestState: () => answer,
      });

    for (const [state, reason] of [
      ["MERGED", "#12 is already merged"],
      ["OPEN", "#12 is no longer in the merge queue"],
    ]) {
      test(`passes with one notice when it is ${state} and not queued`, (t) => {
        assert.deepEqual(verifyWithAnswer(t, pullRequestAnswer({ state, isInMergeQueue: false })), {
          status: 0,
          stdout: [`::notice::${reason}, so this merge group has nothing left to hold back.\n`],
          stderr: [],
        });
      });
    }

    for (const [name, answer, cause] of UNPROVEN_EXIT_ANSWERS) {
      test(`fails when ${name}`, (t) => {
        const { status, stdout, stderr } = verifyWithAnswer(t, answer);
        assert.equal(status, 1);
        assert.deepEqual(stdout, []);
        assert.match(stderr.join(""), GATE_FAILURE);
        assert.match(stderr.join(""), cause);
      });
    }

    for (const [name, state, reason] of [
      ["merged", "MERGED", "is already merged"],
      ["out of the queue", "OPEN", "is no longer in the merge queue"],
    ]) {
      test(`asks GitHub itself and passes when the pull request is ${name}`, (t) => {
        const { status, stdout } = runGateScript(t, SCRIPT, GATE_ENV, {
          queue: QUEUE_WITHOUT_OWN,
          state: pullRequestAnswer({ state, isInMergeQueue: false }),
          prNumber: 12,
        });
        assert.equal(
          stdout,
          `::notice::#12 ${reason}, so this merge group has nothing left to hold back.\n`,
        );
        assert.equal(status, 0);
      });
    }

    for (const [name, queue, cause] of [
      ["queue", null, /did not return the complete queue \(gh: HTTP 502\)/u],
      ["state", QUEUE_WITHOUT_OWN, /did not say whether it is merged or queued \(gh: HTTP 502\)/u],
    ]) {
      test(`names the cause and the fix when gh cannot read the ${name}`, (t) => {
        const { status, stdout, stderr } = runGateScript(t, SCRIPT, GATE_ENV, {
          queue,
          prNumber: 12,
        });
        assert.equal(status, 1);
        assert.equal(stdout, "");
        assert.match(stderr, GATE_FAILURE);
        assert.match(stderr, cause);
      });
    }
  });

  function makePullRequestWaitHarness({ runSnapshots, createSubscriptionImpl, listenEventImpl }) {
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
          return { check_runs: [makeVerdictCheck(300)] };
        }
        if (endpoint.includes("runs/100/artifacts")) {
          return { artifacts: [makeVerdictArtifact(100, 9)] };
        }
        if (endpoint.includes("issues/9/comments")) {
          return [makeVerdictComment(500, passMeta(SHA_A))];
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

  const inProgressRun = makeReviewRun(100, {
    status: "in_progress",
    conclusion: null,
  });

  const completedPassRun = makeReviewRun(100);

  const completedFailRun = makeReviewRun(100, { conclusion: "failure" });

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
    const options = reviewOptions({
      "github-ref": `refs/heads/gh-readonly-queue/main/pr-9-${SHA_A}`,
      "wait-budget-seconds": 240,
    });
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
    assertNoWait(harness);
  });

  test("pull_request with no active review performs 0 wait and fails closed immediately", () => {
    const options = reviewOptions({ "wait-budget-seconds": 240 });

    const noRunHarness = makePullRequestWaitHarness({
      runSnapshots: [[]],
    });
    assert.throws(
      () => verifyPullRequest(noRunHarness.gh, options),
      /no passing trusted review run found/u,
    );
    assertNoWait(noRunHarness);

    const failedHarness = makePullRequestWaitHarness({
      runSnapshots: [[completedFailRun]],
    });
    assert.throws(
      () => verifyPullRequest(failedHarness.gh, options),
      /did not pass \(status=completed, conclusion=failure\)/u,
    );
    assertNoWait(failedHarness);
  });

  test("pull_request event-driven wake passes and explicitly deletes subscription", () => {
    const harness = makePullRequestWaitHarness({
      runSnapshots: [[inProgressRun], [inProgressRun], [completedPassRun]],
    });
    const options = reviewOptions({
      "verdict-bot-login": "review-bot[bot]",
      "verdict-bot-id": 42,
      "wait-budget-seconds": 240,
    });
    const res = verifyPullRequest(harness.gh, options);
    assert.equal(res.verdict, "pass");
    assert.equal(res.provenance, "fresh");
    assert.equal(harness.createdSubs.length, 1);
    assert.equal(harness.createdSubs[0].resourceUrl, "https://github.com/acme/app/pull/9");
    assert.equal(harness.listenCalls.length, 1);
    assert.deepEqual(harness.deletedSubs, ["sub_review_1"]);
    assert.equal(harness.sleepCalls.length, 0);
  });

  test("pull_request falls back to bounded polling on HTTP 422 limit_exceeded and passes", () => {
    const harness = makePullRequestWaitHarness({
      runSnapshots: [[inProgressRun], [inProgressRun], [inProgressRun], [completedPassRun]],
      createSubscriptionImpl() {
        throw new Error(
          "gh: HTTP 422: limit_exceeded (maximum active event subscriptions reached)",
        );
      },
    });
    const options = reviewOptions({
      "verdict-bot-login": "review-bot[bot]",
      "verdict-bot-id": 42,
      "wait-budget-seconds": 240,
      "fallback-poll-interval-seconds": 15,
    });
    const res = verifyPullRequest(harness.gh, options);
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
    const options = reviewOptions({
      "wait-budget-seconds": 120,
      "event-listen-slice-seconds": 60,
    });
    assert.throws(
      () => verifyPullRequest(harness.gh, options),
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

  function runWalkback(
    runs,
    checksBySuite,
    extraOptions = {},
    { jobsByRun = {}, artifactsByRun = {} } = {},
  ) {
    const routes = [
      [(e) => e.includes(`head_sha=${SHA_A}`), () => ({ workflow_runs: runs })],
      [(e) => e.includes("issues/9/comments"), () => [makeVerdictComment(500, passMeta(SHA_A))]],
      [
        (e) => /check-suites\/(\d+)\//u.exec(e),
        (m) => ({ check_runs: checksBySuite[Number(m[1])] ?? [] }),
      ],
      [(e) => /runs\/(\d+)\/jobs/u.exec(e), (m) => ({ jobs: jobsByRun[Number(m[1])] ?? [] })],
      [
        (e) => /runs\/(\d+)\/artifacts/u.exec(e),
        (m) => ({
          artifacts: artifactsByRun[Number(m[1])] ?? [makeVerdictArtifact(Number(m[1]), 9)],
        }),
      ],
    ];
    const gh = {
      rest(endpoint) {
        for (const [match, reply] of routes) {
          const hit = match(endpoint);
          if (hit) return reply(hit);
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
    const options = reviewOptions({
      "verdict-bot-login": "review-bot[bot]",
      "verdict-bot-id": 42,
      "wait-budget-seconds": 0,
      ...extraOptions,
    });
    return verifyPullRequest(gh, options);
  }

  test("accepts a review started by hand only from a human in the configured list", (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "trusted-humans-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const actor = { type: "User", id: 666 };
    const run = makeReviewRun(100, {
      event: "workflow_dispatch",
      head_branch: "main",
      actor,
      triggering_actor: actor,
    });
    const gh = {
      rest(endpoint) {
        if (endpoint.includes("event=workflow_dispatch")) return { workflow_runs: [run] };
        if (endpoint.includes("check-suites/200/")) {
          return {
            check_runs: [
              makeVerdictCheck(300),
              makeVerdictCheck(301, { name: "Verify Trigger / Verify Trigger" }),
            ],
          };
        }
        if (endpoint.includes("runs/100/artifacts")) {
          const context = { ...makeVerdictArtifact(100, 9), id: 401 };
          return {
            artifacts: [
              makeVerdictArtifact(100, 9),
              { ...context, name: "automation-pr-context-9-1" },
            ],
          };
        }
        if (endpoint.includes("issues/9/comments")) {
          return [makeVerdictComment(500, passMeta(SHA_A))];
        }
        return { workflow_runs: [] };
      },
      readArtifactFile(_repo, _id, member) {
        if (member === "partition-summary.json") {
          return JSON.stringify({ pr_number: 9, head_sha: SHA_A, base_ref: "main" });
        }
        return member === "telemetry.jsonl"
          ? makeTelemetry({ runId: 100, attempt: 1, pr: 9, repo: "acme/app" })
          : "";
      },
      sleep() {},
    };
    const verifyWith = (list) => {
      const file = path.join(directory, "trusted-actors.json");
      writeFileSync(file, JSON.stringify(list));
      return verifyPullRequest(
        gh,
        reviewOptions({
          "verdict-bot-login": "review-bot[bot]",
          "verdict-bot-id": 42,
          "trusted-actors-file": file,
        }),
      );
    };

    const listed = verifyWith({ actors: [{ kind: "human", id: 666 }] });
    assert.equal(listed.provenance, "workflow-dispatch");
    assert.throws(() => verifyWith({}), /triggered by an untrusted actor/u);
  });

  test("walks past newer verdictless unrelated-label success run to older passing verdict run", () => {
    const res = runWalkback([makeReviewRun(100), makeReviewRun(101)], {
      200: [makeVerdictCheck(300)],
      201: [],
    });
    assert.equal(res.verdict, "pass");
    assert.equal(res.provenance, "fresh");
    assert.equal(res.runUrl, "https://example.test/runs/100");
  });

  test("walks past newer cancelled run only when verdict never published", () => {
    const job = (steps) => ({
      ...makeVerdictCheck(301, { conclusion: "cancelled" }),
      run_id: 101,
      steps,
    });
    const pass = makeReviewRun(100);
    const cancelled = makeReviewRun(101, { conclusion: "cancelled" });
    const passChk = makeVerdictCheck(300);
    const canChk = makeVerdictCheck(301, { conclusion: "cancelled" });
    const noPub = { jobsByRun: { 101: [job([])] }, artifactsByRun: { 101: [] } };
    const skipStep = { name: "Publish PR verdict", status: "completed", conclusion: "skipped" };
    const pubStep = { name: "Publish PR verdict", status: "completed", conclusion: "cancelled" };

    const noArtifacts = { artifactsByRun: { 101: [] } };
    for (const [checks, extra] of [
      [[], noArtifacts],
      [[makeVerdictCheck(301, { conclusion: "skipped" })], noArtifacts],
      [[canChk], noPub],
      [[canChk], { jobsByRun: { 101: [job([skipStep])] }, artifactsByRun: { 101: [] } }],
    ]) {
      const res = runWalkback([pass, cancelled], { 200: [passChk], 201: checks }, {}, extra);
      assert.equal(res.verdict, "pass");
      assert.equal(res.runUrl, "https://example.test/runs/100");
    }

    const structuredOutput = {
      id: 401,
      name: "automation-structured-output-security-review-9-101-1",
      expired: true,
      workflow_run: { id: 101 },
    };
    const blockedCases = [
      [[cancelled], { 201: [canChk] }, noPub, {}],
      [[cancelled], { 201: [canChk] }, noPub, { exempt: true, "exempt-label": "test-exempt" }],
      [
        [pass, cancelled],
        { 200: [passChk], 201: [makeVerdictCheck(301, { conclusion: "skipped" })] },
        { artifactsByRun: { 101: [structuredOutput] } },
        {},
      ],
      [
        [pass, cancelled],
        { 200: [passChk], 201: [canChk] },
        { jobsByRun: { 101: [] }, artifactsByRun: { 101: [] } },
        {},
      ],
      [
        [pass, cancelled],
        { 200: [passChk], 201: [canChk] },
        { jobsByRun: { 101: [job([pubStep])] }, artifactsByRun: { 101: [] } },
        {},
      ],
      [
        [pass, cancelled],
        { 200: [passChk], 201: [canChk] },
        { jobsByRun: { 101: [job([])] }, artifactsByRun: { 101: [makeVerdictArtifact(101, 9)] } },
        {},
      ],
    ];
    for (const [runs, checks, extra, opts] of blockedCases) {
      assert.throws(
        () => runWalkback(runs, checks, opts, extra),
        /runs\/101.*conclusion=cancelled/u,
      );
    }

    assert.throws(
      () =>
        runWalkback(
          [
            pass,
            makeReviewRun(101, { conclusion: "failure" }),
            makeReviewRun(102, { conclusion: "cancelled" }),
          ],
          { 200: [passChk], 201: [], 202: [makeVerdictCheck(302, { conclusion: "cancelled" })] },
          {},
          {
            jobsByRun: {
              102: [
                { ...makeVerdictCheck(302, { conclusion: "cancelled" }), run_id: 102, steps: [] },
              ],
            },
            artifactsByRun: { 102: [] },
          },
        ),
      /runs\/101.*conclusion=failure/u,
    );
  });

  test("never bypasses newer failed/timed_out/startup_failure/action_required or sandwiched failure/active runs", () => {
    for (const conclusion of ["failure", "timed_out", "startup_failure", "action_required"]) {
      assert.throws(
        () =>
          runWalkback([makeReviewRun(100), makeReviewRun(101, { conclusion })], {
            200: [makeVerdictCheck(300)],
            201: [],
          }),
        new RegExp(`runs/101.*conclusion=${conclusion}`, "u"),
      );
    }

    assert.throws(
      () =>
        runWalkback(
          [makeReviewRun(100), makeReviewRun(101, { conclusion: "failure" }), makeReviewRun(102)],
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
        runWalkback([makeReviewRun(100), makeReviewRun(101), makeReviewRun(102)], {
          200: [makeVerdictCheck(300)],
          201: [makeVerdictCheck(301, { conclusion: "failure" })],
          202: [],
        }),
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
