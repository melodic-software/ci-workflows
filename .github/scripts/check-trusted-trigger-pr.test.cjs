"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  ACTION_DIR,
  REPO_ROOT,
  RUN_ID,
  SHA_MAIN,
  createFakeGitHub,
  makeListFile,
  moduleUrl,
  parseOutputs,
} = require("./check-trusted-trigger-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const ACTORS = {
  human: { id: 101, kind: "human", login: "owner-user" },
  lanesApp: { id: 201, kind: "bot", login: "automation-lanes[bot]" },
};

const SHA_PR = "2".repeat(40);

test("evaluateTrigger require-pr=true validates PR fork, base branch, author, GraphQL fallback, and CLI + report-api-budget integration", async () => {
  const dir = makeTemporaryDirectory("ctt-pr-cli-");
  const listPath = makeListFile(dir, ACTORS);
  const { createGitHub, GitHubError } = await import(moduleUrl("github-client.mjs"));
  const { loadTrustedList, evaluateTrigger, main } = await import(
    moduleUrl("check-trusted-trigger.mjs")
  );
  const list = loadTrustedList(listPath);

  const pullRoutes = {
    [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: 1,
      triggering_actor: { id: ACTORS.human.id },
    },
  };

  const evaluate = ({ routes, onRequest, ...options }) =>
    evaluateTrigger({
      repository: "acme/repo",
      list,
      runId: RUN_ID,
      runAttempt: "1",
      github: createFakeGitHub({ ...pullRoutes, ...routes }, { GitHubError, onRequest }),
      ...options,
    });

  const goodPrEvent = {
    sender: { id: ACTORS.human.id },
    repository: { default_branch: "main" },
    pull_request: {
      number: 42,
      user: { id: ACTORS.human.id },
      head: { ref: "feat/x", sha: SHA_PR, repo: { full_name: "acme/repo" } },
      base: { ref: "main", sha: SHA_MAIN },
    },
  };
  const okPr = await evaluate({ eventName: "pull_request", event: goodPrEvent });
  assert.equal(okPr.proceed, "true");
  assert.equal(okPr["pr-number"], "42");
  assert.equal(okPr["head-sha"], SHA_PR);

  await assert.rejects(
    () =>
      evaluate({
        eventName: "pull_request",
        event: {
          ...goodPrEvent,
          pull_request: {
            ...goodPrEvent.pull_request,
            head: {
              ref: "feat/x",
              sha: SHA_PR,
              repo: { full_name: "fork/repo" },
            },
          },
        },
      }),
    (e) => e.reason === "fork",
  );

  const gqlFallback = await evaluate({
    eventName: "workflow_run",
    event: {
      sender: { id: ACTORS.human.id },
      repository: { default_branch: "main" },
      workflow_run: {
        head_sha: SHA_PR,
        head_repository: { full_name: "acme/repo" },
        actor: { id: ACTORS.human.id },
        triggering_actor: { id: ACTORS.human.id },
      },
    },
    routes: {
      [`GET /repos/acme/repo/commits/${SHA_PR}/pulls?per_page=100&page=1`]: () => {
        throw new GitHubError(500, "rest fail");
      },
      "POST /graphql": {
        data: {
          repository: {
            object: {
              associatedPullRequests: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    number: 51,
                    state: "OPEN",
                    isDraft: false,
                    mergedAt: null,
                    headRefName: "feat/gql",
                    headRefOid: SHA_PR,
                    baseRefName: "main",
                    baseRefOid: SHA_MAIN,
                    headRepository: { nameWithOwner: "acme/repo" },
                    author: {
                      __typename: "User",
                      login: "owner-user",
                      databaseId: ACTORS.human.id,
                    },
                    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  },
                ],
              },
            },
          },
        },
      },
    },
  });
  assert.equal(gqlFallback.proceed, "true");
  assert.equal(gqlFallback["pr-number"], "51");

  const headLagRequested = [];
  await assert.rejects(
    () =>
      evaluate({
        eventName: "workflow_dispatch",
        event: {
          sender: { id: ACTORS.human.id },
          repository: { default_branch: "main" },
        },
        prNumber: "42",
        sleep: async () => {},
        routes: {
          "GET /repos/acme/repo/pulls/42": goodPrEvent.pull_request,
          "GET /repos/acme/repo/git/ref/heads/feat/x": {
            object: { sha: SHA_MAIN },
          },
        },
        onRequest: ({ method, apiPath }) => headLagRequested.push(`${method} ${apiPath}`),
      }),
    (e) => e.reason === "head-lag",
  );
  assert.ok(headLagRequested.includes("GET /repos/acme/repo/git/ref/heads/feat/x"));

  const runnerTemp = path.join(dir, "runner-temp");
  fs.mkdirSync(runnerTemp, { recursive: true });
  const prevRunnerTemp = process.env.RUNNER_TEMP;
  const prevBudgetToken = process.env.API_BUDGET_TOKEN;
  process.env.RUNNER_TEMP = runnerTemp;
  process.env.API_BUDGET_TOKEN = "github-token";
  try {
    const resetEpoch = String(Math.floor(Date.now() / 1000) + 300);
    const makeHeaders = (resource, remaining, used) => ({
      "content-type": "application/json",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": String(remaining),
      "x-ratelimit-used": String(used),
      "x-ratelimit-reset": resetEpoch,
      "x-ratelimit-resource": resource,
    });
    let calls = 0;
    const github = createGitHub({
      token: "test-token",
      apiUrl: "https://api.example",
      sleep: async () => {},
      fetchImpl: async (url) => {
        calls += 1;
        if (String(url).endsWith(`/repos/acme/repo/actions/runs/${RUN_ID}`)) {
          return new Response(
            JSON.stringify({
              id: Number(RUN_ID),
              run_attempt: 1,
              triggering_actor: { id: ACTORS.lanesApp.id },
            }),
            { status: 200, headers: makeHeaders("core", 4999, 1) },
          );
        }
        if (String(url).endsWith("/graphql")) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issueFields: {
                    nodes: [
                      {
                        __typename: "IssueFieldSingleSelect",
                        fullDatabaseId: "48000001",
                        name: "Work status",
                        options: [{ fullDatabaseId: "84000001", name: "agent-ready" }],
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200, headers: makeHeaders("graphql", 4999, 1) },
          );
        }
        return new Response("{}", {
          status: 404,
          headers: makeHeaders("core", 4998, 2),
        });
      },
    });
    const eventPath = path.join(dir, "cli-event.json");
    const outputPath = path.join(dir, "cli-output");
    const summaryPath = path.join(dir, "cli-summary");
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        action: "field_added",
        sender: { id: ACTORS.lanesApp.id, type: "Bot" },
        issue: { number: 88 },
        issue_field: { id: 48000001 },
        issue_field_value: { option: { id: 84000001 } },
      }),
    );
    fs.writeFileSync(outputPath, "");
    fs.writeFileSync(summaryPath, "");

    await main({
      env: {
        RUNNER_TEMP: runnerTemp,
        API_BUDGET_TOKEN: "github-token",
        EVENT_NAME: "issues",
        EVENT_PATH: eventPath,
        REPOSITORY: "acme/repo",
        TRUSTED_ACTORS_PATH: listPath,
        LANES_APP_ID: String(ACTORS.lanesApp.id),
        REQUIRE_PR: "false",
        REQUIRE_KIND: "human",
        APP_FIELD_NAME: "Work status",
        APP_FIELD_OPTION_NAME: "agent-ready",
        GITHUB_RUN_ID: RUN_ID,
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: outputPath,
      },
      github,
    });
    assert.equal(calls, 2);
    const out = parseOutputs(fs.readFileSync(outputPath, "utf8"));
    assert.equal(out.proceed, "true");
    assert.equal(out.reason, "ok");

    const reportOut = spawnSync(
      "bash",
      [path.join(REPO_ROOT, ".github", "actions", "_shared", "report-api-budget.sh")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          API_BUDGET_FORMAT: "brief",
          RUNNER_TEMP: runnerTemp,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_OUTPUT: outputPath,
          TOKENS: "github-token",
          GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/verify-trigger.yml@refs/heads/main",
          GITHUB_JOB: "verify-trigger",
          GITHUB_RUN_ID: RUN_ID,
          GITHUB_RUN_ATTEMPT: "1",
        },
      },
    );
    assert.equal(reportOut.status, 0, reportOut.stderr);
    assert.match(reportOut.stdout, /^api-calls github-token=2 graphql=1$/mu);
    assert.doesNotMatch(reportOut.stdout, /::notice title=api-/u);

    const cliOutPath = path.join(dir, "sub-out");
    fs.writeFileSync(cliOutPath, "");
    const cli = spawnSync(process.execPath, [path.join(ACTION_DIR, "check-trusted-trigger.mjs")], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        TRUSTED_ACTORS_PATH: listPath,
        EVENT_PATH: path.join(dir, "missing.json"),
        GITHUB_OUTPUT: cliOutPath,
      },
    });
    assert.equal(cli.status, 0, cli.stderr);
    const cliOut = parseOutputs(fs.readFileSync(cliOutPath, "utf8"));
    assert.equal(cliOut.proceed, "false");
    assert.equal(cliOut.reason, "no-pr");

    const prevExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const rateLimitGitHub = createGitHub({
        token: "test-token",
        apiUrl: "https://api.example",
        sleep: async () => {},
        fetchImpl: async (url) => {
          const pathPart = new URL(String(url)).pathname;
          if (pathPart === "/repos/acme/repo/pulls/42") {
            return new Response(JSON.stringify(goodPrEvent.pull_request), {
              status: 200,
              headers: makeHeaders("core", 0, 5000),
            });
          }
          if (pathPart === "/repos/acme/repo/git/ref/heads/feat/x") {
            return new Response(JSON.stringify({ object: { sha: SHA_PR } }), {
              status: 200,
              headers: makeHeaders("core", 0, 5000),
            });
          }
          return new Response("{}", {
            status: 404,
            headers: makeHeaders("core", 0, 5000),
          });
        },
      });
      const runRateStopped = async (name) => {
        const rateStopOut = path.join(dir, name);
        fs.writeFileSync(rateStopOut, "");
        await main({
          env: {
            RUNNER_TEMP: runnerTemp,
            API_BUDGET_TOKEN: "github-token",
            EVENT_NAME: "workflow_dispatch",
            EVENT_PATH: eventPath,
            PR_NUMBER: "42",
            REPOSITORY: "acme/repo",
            TRUSTED_ACTORS_PATH: listPath,
            FAULT_REASON: "true",
            GITHUB_RUN_ID: RUN_ID,
            GITHUB_RUN_ATTEMPT: "1",
            GITHUB_OUTPUT: rateStopOut,
          },
          github: rateLimitGitHub,
        });
        assert.equal(process.exitCode, undefined);
        return parseOutputs(fs.readFileSync(rateStopOut, "utf8"));
      };
      const firstRateOut = await runRateStopped("rate-stop-out");
      assert.equal(firstRateOut.proceed, "false");
      assert.equal(firstRateOut.reason, "read-fault");

      const secondRateOut = await runRateStopped("rate-stop-out-2");
      assert.equal(secondRateOut.proceed, "false");
      assert.equal(secondRateOut.reason, "read-fault");
    } finally {
      process.exitCode = prevExitCode;
    }
  } finally {
    if (prevRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = prevRunnerTemp;
    if (prevBudgetToken === undefined) delete process.env.API_BUDGET_TOKEN;
    else process.env.API_BUDGET_TOKEN = prevBudgetToken;
  }
});

test("a repeated read sends the kept ETag and reuses the body of a 304", async () => {
  const { createGitHub } = await import(moduleUrl("github-client.mjs"));
  const { createRateLimitLatch } = await import("../actions/setup-api-budget/rate-guard.mjs");
  const sentTags = [];
  const github = createGitHub({
    token: "test-token",
    latch: createRateLimitLatch({ stopFile: null }),
    fetchImpl: async (_url, { headers }) => {
      const tag = new Headers(headers).get("if-none-match");
      sentTags.push(tag);
      return tag
        ? new Response(null, { status: 304 })
        : new Response('{"number":42}', {
            status: 200,
            headers: { "content-type": "application/json", etag: '"v1"' },
          });
    },
  });
  const read = () => github("GET", "/repos/acme/repo/pulls/42");
  assert.equal((await read()).number, 42);
  assert.equal((await read()).number, 42);
  assert.deepEqual(sentTags, [null, '"v1"']);
});

test("createGitHub redacts active token and credential shapes from GitHubError.detail", async () => {
  const { createGitHub, GitHubError } = await import(moduleUrl("github-client.mjs"));
  const { createRateLimitLatch } = await import("../actions/setup-api-budget/rate-guard.mjs");
  const activeToken = "test-active-token-value-12345";
  const leakedPat = `${"ghp"}_${"a".repeat(36)}`;
  const leakedAnthropic = `${"sk-ant"}-${"b".repeat(24)}`;
  const github = createGitHub({
    token: activeToken,
    latch: createRateLimitLatch({ stopFile: null }),
    fetchImpl: async () =>
      new Response(`rejected ${activeToken} ${leakedPat} ${leakedAnthropic}`, {
        status: 401,
      }),
  });
  await assert.rejects(
    () => github("GET", "/repos/acme/repo/pulls/42"),
    (error) => {
      assert.ok(error instanceof GitHubError);
      assert.equal(error.status, 401);
      assert.equal(error.detail.includes(activeToken), false);
      assert.equal(error.detail.includes(leakedPat), false);
      assert.equal(error.detail.includes(leakedAnthropic), false);
      assert.match(error.detail, /\[redacted\]/u);
      return true;
    },
  );
});

test("createGitHub shares the 60s cumulative 5xx retry budget across requests on one client", async () => {
  const { createGitHub } = await import(moduleUrl("github-client.mjs"));
  const { createRateLimitLatch } = await import("../actions/setup-api-budget/rate-guard.mjs");
  let waitedMs = 0;
  let clock = 0;
  const github = createGitHub({
    token: "test-token",
    latch: createRateLimitLatch({ stopFile: null }),
    random: () => 1,
    now: () => clock,
    log: () => {},
    sleep: async (ms) => {
      waitedMs += ms;
      clock += ms;
    },
    fetchImpl: async () => new Response("error", { status: 502 }),
  });
  for (let i = 0; i < 15; i += 1) {
    await assert.rejects(() => github("GET", `/repos/acme/repo/pulls/${i}`));
  }
  assert.equal(waitedMs, 60_000);
});
