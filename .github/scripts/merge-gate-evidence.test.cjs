"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { reviewFileOf } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const GATES = path.resolve(__dirname, "..", "actions", "pr-require-checks");
const CHECK = path.join(GATES, "check-queue-holds", "check.mjs");
const VERIFY = path.join(GATES, "require-review-verdict", "verify.mjs");
const SHA = "a".repeat(40);
const BASE_TIP = "c".repeat(40);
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
    resourceSpans: [{ scopeSpans: [{ spans: [{ status: { code: 1 }, attributes }] }] }],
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

function gateGh({
  run,
  artifacts = [],
  checkRuns = true,
  reviewed = {},
  comment = "code=pass security=pass",
}) {
  const isDispatch = run?.event === "workflow_dispatch";
  const routes = [
    ["event=workflow_dispatch", { workflow_runs: isDispatch ? [run] : [] }],
    ["head_sha=", { workflow_runs: run && !isDispatch ? [run] : [] }],
    ["git/ref/heads/", { object: { sha: BASE_TIP } }],
    [`compare/${BASE_TIP}...${SHA}`, { status: "behind" }],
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
          body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA} outcome=pass ${comment} -->`,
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
        "review-state.json": JSON.stringify({
          pr_number: 20,
          head_sha: SHA,
          base_ref: "main",
          code_review: { verdict: "pass", provenance: "" },
          security_review: { verdict: "pass", provenance: "" },
          ...reviewed,
        }),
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
  assert.deepEqual(await verdictOf(gateGh({ run, artifacts: [context, otel] })), {
    verdict: "pass",
    provenance: "workflow-dispatch",
    runUrl: RUN_URL,
  });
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

test("a workflow_dispatch review counts only for the base branch that it recorded", async () => {
  const context = "automation-pr-context-20-1";
  const otel = "automation-otel-review-20-100-1";
  const reviewed = (branch, artifacts) =>
    verdictOf(
      gateGh({
        run: reviewRun({ event: "workflow_dispatch", head_branch: branch }),
        artifacts,
      }),
      { "base-ref": branch },
    );
  assert.equal((await reviewed("main", [context, otel])).verdict, "pass");
  await assert.rejects(
    reviewed("release", [context, otel]),
    /reviewed base 'main' instead of 'release'/u,
  );
  await assert.rejects(reviewed("main", [context]), /reviewed base 'missing' instead of 'main'/u);
});

test("a workflow_dispatch review still counts after its one-day context expired, by its review file", async () => {
  const run = reviewRun({ event: "workflow_dispatch" });
  const otel = "automation-otel-review-20-100-1";
  const file = "automation-review-state-20-100-1";
  const judge = (artifacts, reviewed, bot = {}) =>
    verdictOf(gateGh({ run, artifacts, reviewed }), {
      "base-ref": "main",
      "verdict-bot-login": "",
      ...bot,
    });
  assert.equal((await judge([otel, file])).provenance, "workflow-dispatch");
  for (const other of [{ head_sha: "b".repeat(40) }, { pr_number: 21 }]) {
    await assert.rejects(judge([otel, file], other), /does not match PR #20/u);
  }
  await assert.rejects(judge([otel], {}), /its record has expired, so start a new review/u);
  const bot = { "verdict-bot-login": "review-bot[bot]" };
  assert.equal((await judge([file], {}, bot)).provenance, "fresh");
  await assert.rejects(
    judge([file], { base_ref: "release" }, bot),
    /reviewed base 'release' instead of 'main'/u,
  );
});

const ONE_STAGE = {
  "security-review": ["code review", "code=skip security=pass"],
  "code-review": ["security review", "code=pass security=skip"],
  "spec-verify": ["code review", "code=skip security=skip"],
};
const CONTEXT_FILE = "automation-pr-context-20-1";
const TELEMETRY = "automation-otel-review-20-100-1";
const REVIEW_FILE = "automation-review-state-20-100-1";

async function judgeByHand(settings, artifacts, options = {}) {
  const { comment, base = "main", ...reviewed } = options;
  const text = await reviewFileOf(settings, { prNumber: 20, runId: 100 });
  return verdictOf(
    gateGh({
      run: reviewRun({ event: "workflow_dispatch" }),
      artifacts,
      reviewed: { ...JSON.parse(text), ...reviewed },
      comment,
    }),
    { "base-ref": base },
  );
}

for (const [stage, [missing, comment]] of Object.entries(ONE_STAGE)) {
  test(`a hand-started run of ${stage} alone is not a full review`, async () => {
    for (const artifacts of [
      [CONTEXT_FILE, TELEMETRY, REVIEW_FILE],
      [TELEMETRY, REVIEW_FILE],
      [REVIEW_FILE],
    ]) {
      await assert.rejects(
        judgeByHand({ STAGE: stage }, artifacts),
        new RegExp(`its ${missing} is 'skip'`, "u"),
      );
    }
    await assert.rejects(
      judgeByHand({ STAGE: stage }, [CONTEXT_FILE, TELEMETRY], { comment }),
      /verdict comment status: not_pass/u,
    );
  });
}

test("a hand-started run of both reviews counts, also when CI Status accepts why one was skipped", async () => {
  const docsOnly = { SEC_SKIP: "true", SEC_SKIP_REASON: "docs-only-low-risk" };
  const limited = { verdict: "skip", provenance: "degraded-deterministic" };
  for (const [settings, state] of [
    [{}, {}],
    [docsOnly, {}],
    [{}, { code_review: limited }],
    [{}, { unseen_files: [{ filename: "a.ts", reason: "git treats it as binary" }] }],
    [{}, { unseen_files: undefined }],
  ]) {
    const { provenance } = await judgeByHand(settings, [CONTEXT_FILE, TELEMETRY, REVIEW_FILE], {
      ...state,
      comment: "code=unknown security=unknown",
    });
    assert.equal(provenance, "workflow-dispatch");
  }
  assert.equal((await judgeByHand({}, [CONTEXT_FILE, TELEMETRY])).provenance, "workflow-dispatch");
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
    await verdictOf(gateGh({ run: reviewRun({ conclusion: "skipped" }) }), exempt),
    withRun,
  );
  assert.deepEqual(await verdictOf(gateGh({ run: reviewRun() }), exempt), withRun);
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
  assert.equal(holds.result.stdout, "Checked merge-queue PR(s) 20: no holds active.\n");
  assertQueueRead(holds.calls[0]);

  const verdict = runGate(VERIFY, {
    EVENT_NAME: "merge_group",
    OPTIONS_JSON: JSON.stringify({ exempt: true }),
  });
  assert.equal(verdict.result.status, 0, verdict.result.stderr);
  assert.equal(verdict.result.stdout, "Verified review verdict: exempt (exempt:caller-exempt)\n");
  assertQueueRead(verdict.calls[0]);
  assert.deepEqual(verdict.calls[1], ["api", "repos/acme/app/pulls/20"]);
});
