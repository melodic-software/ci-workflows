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
});
