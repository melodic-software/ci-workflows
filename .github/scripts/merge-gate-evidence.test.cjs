"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const GATES = path.resolve(__dirname, "..", "actions", "pr-require-checks");
const CHECK = path.join(GATES, "check-queue-holds", "check.mjs");
const VERIFY = path.join(GATES, "require-review-verdict", "verify.mjs");
const SHA = "a".repeat(40);
const RUN_URL = "https://example.test/runs/100";
const REVIEW_WORKFLOW = ".github/workflows/on-pull-request-review.yml";

const loadVerify = () => import(pathToFileURL(VERIFY).href);

function telemetryJsonl() {
  const attributes = Object.entries({
    "automation.stage": "review",
    "automation.capability": "pull-request-review",
    "automation.status": "pass",
    "cicd.pipeline.run.id": "100",
    "automation.entity.kind": "pr",
    "automation.entity.id": "20",
    "automation.repository": "acme/app",
  }).map(([key, stringValue]) => ({ key, value: { stringValue } }));
  const stage = {
    schemaVersion: 1,
    eventType: "stage.completed",
    stage: "review",
    status: "completed",
    repository: "acme/app",
    runRef: { id: 100, attempt: 1 },
    dispatchMetadata: {
      capability: "pull-request-review",
      outcome: "success",
      entityKind: "pr",
      entityId: "20",
      runId: "100",
      runAttempt: "1",
      baseRef: "main",
    },
  };
  const span = {
    resourceSpans: [
      { scopeSpans: [{ spans: [{ status: { code: 1 }, attributes }] }] },
    ],
  };
  return `${JSON.stringify(stage)}\n${JSON.stringify(span)}\n`;
}

function reviewRun(overrides) {
  return {
    id: 100,
    run_attempt: 1,
    path: REVIEW_WORKFLOW,
    head_sha: SHA,
    head_branch: "main",
    head_repository: { full_name: "acme/app" },
    event: "pull_request",
    pull_requests: [{ number: 20 }],
    status: "completed",
    conclusion: "success",
    check_suite_id: 200,
    html_url: RUN_URL,
    ...overrides,
  };
}

function gateGh({ run, artifacts = [], checkRuns = true }) {
  const isDispatch = run?.event === "workflow_dispatch";
  const routes = [
    ["event=workflow_dispatch", { workflow_runs: isDispatch ? [run] : [] }],
    ["head_sha=", { workflow_runs: run && !isDispatch ? [run] : [] }],
    [
      "runs/100/artifacts",
      {
        artifacts: artifacts.map((name, index) => ({
          id: 400 + index,
          name,
          expired: false,
          workflow_run: { id: 100 },
        })),
      },
    ],
    [
      "issues/20/comments",
      [
        {
          id: 500,
          user: { type: "Bot", login: "review-bot[bot]", id: 42 },
          updated_at: "2026-12-21T10:00:05Z",
          body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA} outcome=pass code=pass security=pass -->`,
        },
      ],
    ],
  ];
  return {
    rest(endpoint) {
      const checkName = /check_name=([^&]+)/u.exec(endpoint)?.[1];
      if (checkName) {
        const name = decodeURIComponent(checkName);
        const passing = {
          id: 300,
          app: { slug: "github-actions" },
          name,
          status: "completed",
          conclusion: "success",
          started_at: "2026-12-21T10:00:00Z",
          completed_at: "2026-12-21T10:00:10Z",
        };
        return { check_runs: checkRuns ? [passing] : [] };
      }
      const route = routes.find(([needle]) => endpoint.includes(needle));
      assert.ok(route, `unexpected endpoint ${endpoint}`);
      return route[1];
    },
    readArtifactFile(_repo, _id, member) {
      const files = {
        "partition-summary.json": JSON.stringify({
          pr_number: 20,
          head_sha: SHA,
        }),
        "telemetry.jsonl": telemetryJsonl(),
      };
      return files[member] ?? "";
    },
    sleep() {},
  };
}

async function verdictOf(gh, options = {}) {
  const { parseOptions, verifyReviewVerdict } = await loadVerify();
  return verifyReviewVerdict({
    gh,
    eventName: "pull_request",
    prNumber: "20",
    headSha: SHA,
    options: parseOptions(
      JSON.stringify({
        repository: "acme/app",
        "verdict-bot-login": "review-bot[bot]",
        "verdict-bot-id": 42,
        ...options,
      }),
      {},
    ),
  });
}

test("a workflow_dispatch review passes on its own telemetry, else on the verdict comment", async () => {
  const run = reviewRun({ event: "workflow_dispatch" });
  const context = "automation-pr-context-20-1";
  const otel = "automation-otel-review-20-100-1";
  assert.deepEqual(
    await verdictOf(gateGh({ run, artifacts: [context, otel] })),
    {
      verdict: "pass",
      provenance: "workflow-dispatch",
      runUrl: RUN_URL,
    },
  );
  assert.deepEqual(await verdictOf(gateGh({ run, artifacts: [context] })), {
    verdict: "pass",
    provenance: "fresh",
    runUrl: RUN_URL,
  });
  await assert.rejects(
    verdictOf(gateGh({ run, artifacts: [context] }), {
      "verdict-bot-id": 7,
    }),
    /verdict comment status: missing/u,
  );
  await assert.rejects(
    verdictOf(
      gateGh({
        run,
        artifacts: [context, "automation-otel-review-21-100-1"],
      }),
    ),
    /holds the review record of another pull request/u,
  );
});

test("an exempt pull request reports the exemption and the run it saw", async () => {
  const exempt = { exempt: true, "exempt-label": "release PR" };
  const expected = { verdict: "exempt", provenance: "exempt:release PR" };
  assert.deepEqual(await verdictOf(gateGh({}), exempt), {
    ...expected,
    runUrl: "",
  });
  const withRun = { ...expected, runUrl: RUN_URL };
  assert.deepEqual(
    await verdictOf(
      gateGh({ run: reviewRun({ conclusion: "skipped" }) }),
      exempt,
    ),
    withRun,
  );
  assert.deepEqual(
    await verdictOf(gateGh({ run: reviewRun() }), exempt),
    withRun,
  );
  assert.deepEqual(
    await verdictOf(gateGh({ run: reviewRun(), checkRuns: false }), exempt),
    withRun,
  );
});

function runGate(script, env) {
  const dir = makeTemporaryDirectory("merge-gate-");
  const log = path.join(dir, "gh.log");
  const pullRequest = {
    number: 20,
    labels: { totalCount: 0, nodes: [] },
    author: { __typename: "User" },
  };
  const entries = { totalCount: 1, nodes: [{ position: 1, pullRequest }] };
  const queue = { data: { repository: { mergeQueue: { entries } } } };
  const pull = {
    head: { sha: SHA, repo: { full_name: "acme/app" } },
    user: { login: "alice" },
  };
  fs.writeFileSync(
    path.join(dir, "gh"),
    [
      `#!${process.execPath}`,
      `const args = process.argv.slice(2);`,
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");`,
      `const answers = { graphql: ${JSON.stringify(queue)}, "repos/acme/app/pulls/20": ${JSON.stringify(pull)} };`,
      `process.stdout.write(JSON.stringify(answers[args[1]] ?? { workflow_runs: [] }));`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      GITHUB_REPOSITORY: "acme/app",
      GITHUB_REF: `refs/heads/gh-readonly-queue/main/pr-20-${SHA}`,
      ...env,
    },
  });
  const calls = fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { result, calls };
}

function assertQueueRead(call) {
  assert.deepEqual(call.slice(0, 3), ["api", "graphql", "-f"]);
  assert.match(call[3], /^query=query\(\$o: String!.*mergeQueue/su);
  assert.equal(call.slice(4).join(" "), "-f o=acme -f r=app -f b=main");
}

test("both merge gates read the queue through the gh command line", () => {
  const holds = runGate(CHECK, {});
  assert.equal(holds.result.status, 0, holds.result.stderr);
  assert.equal(
    holds.result.stdout,
    "Checked merge-queue PR(s) 20: no holds active.\n",
  );
  assertQueueRead(holds.calls[0]);

  const verdict = runGate(VERIFY, {
    EVENT_NAME: "merge_group",
    OPTIONS_JSON: JSON.stringify({ exempt: true }),
  });
  assert.equal(verdict.result.status, 0, verdict.result.stderr);
  assert.equal(
    verdict.result.stdout,
    "Verified review verdict: exempt (exempt:caller-exempt)\n",
  );
  assertQueueRead(verdict.calls[0]);
  assert.deepEqual(verdict.calls[1], ["api", "repos/acme/app/pulls/20"]);
});
