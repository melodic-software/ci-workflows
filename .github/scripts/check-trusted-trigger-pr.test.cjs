"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "check-trusted-trigger",
);
const BUDGET_LIBRARY = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "setup-api-budget",
);

const moduleUrl = (name) => pathToFileURL(path.join(ACTION_DIR, name)).href;

const ACTORS = {
  human: { id: 101, kind: "human", login: "owner-user" },
  lanesApp: { id: 201, kind: "bot", login: "automation-lanes[bot]" },
};

const SHA_MAIN = "1".repeat(40);
const SHA_PR = "2".repeat(40);
const RUN_ID = "50000001";

function parseOutputs(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([A-Za-z0-9_-]+)<<(.+)$/u.exec(lines[i]);
    if (!match) continue;
    const [, key, delim] = match;
    const body = [];
    for (i += 1; i < lines.length && lines[i] !== delim; i += 1) {
      body.push(lines[i]);
    }
    out[key] = body.join("\n");
  }
  return out;
}

function makeListFile(dir) {
  const listPath = path.join(dir, "trusted-actors.json");
  fs.writeFileSync(
    listPath,
    JSON.stringify({ version: 1, actors: Object.values(ACTORS) }),
  );
  return listPath;
}

function createFakeGitHub(routes, { GitHubError, onRequest } = {}) {
  return async (method, apiPath, body) => {
    onRequest?.({ method, apiPath, body });
    const key = `${method} ${apiPath}`;
    if (!(key in routes)) {
      if (GitHubError) {
        throw new GitHubError(404, key);
      }
      const err = new Error(`404 ${key}`);
      err.name = "GitHubError";
      err.status = 404;
      throw err;
    }
    const entry = routes[key];
    const value = typeof entry === "function" ? await entry(body) : entry;
    if (value instanceof Error) throw value;
    return structuredClone(value);
  };
}

test("evaluateTrigger require-pr=true validates PR fork, base branch, author, GraphQL fallback, and CLI + report-api-budget integration", async () => {
  const dir = makeTemporaryDirectory("ctt-pr-cli-");
  const listPath = makeListFile(dir);
  const { createGitHub, GitHubError } = await import(
    moduleUrl("github-client.mjs")
  );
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
  const okPr = await evaluateTrigger({
    eventName: "pull_request",
    event: goodPrEvent,
    repository: "acme/repo",
    list,
    runId: RUN_ID,
    runAttempt: "1",
    github: createFakeGitHub(pullRoutes, { GitHubError }),
  });
  assert.equal(okPr.proceed, "true");
  assert.equal(okPr["pr-number"], "42");
  assert.equal(okPr["head-sha"], SHA_PR);

  await assert.rejects(
    () =>
      evaluateTrigger({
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
        repository: "acme/repo",
        list,
        runId: RUN_ID,
        runAttempt: "1",
        github: createFakeGitHub(pullRoutes, { GitHubError }),
      }),
    (e) => e.reason === "fork",
  );

  const gqlFallback = await evaluateTrigger({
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
    repository: "acme/repo",
    list,
    runId: RUN_ID,
    runAttempt: "1",
    github: createFakeGitHub(
      {
        ...pullRoutes,
        [`GET /repos/acme/repo/commits/${SHA_PR}/pulls?per_page=100&page=1`]:
          () => {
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
      { GitHubError },
    ),
  });
  assert.equal(gqlFallback.proceed, "true");
  assert.equal(gqlFallback["pr-number"], "51");

  const headLagRequested = [];
  await assert.rejects(
    () =>
      evaluateTrigger({
        eventName: "workflow_dispatch",
        event: {
          sender: { id: ACTORS.human.id },
          repository: { default_branch: "main" },
        },
        prNumber: "42",
        repository: "acme/repo",
        list,
        runId: RUN_ID,
        runAttempt: "1",
        sleep: async () => {},
        github: createFakeGitHub(
          {
            ...pullRoutes,
            "GET /repos/acme/repo/pulls/42": goodPrEvent.pull_request,
            "GET /repos/acme/repo/git/ref/heads/feat/x": {
              object: { sha: SHA_MAIN },
            },
          },
          {
            GitHubError,
            onRequest: ({ method, apiPath }) =>
              headLagRequested.push(`${method} ${apiPath}`),
          },
        ),
      }),
    (e) => e.reason === "head-lag",
  );
  assert.ok(
    headLagRequested.includes("GET /repos/acme/repo/git/ref/heads/feat/x"),
  );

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
                        options: [
                          { fullDatabaseId: "84000001", name: "agent-ready" },
                        ],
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
      [
        path.join(
          REPO_ROOT,
          ".github",
          "actions",
          "_shared",
          "report-api-budget.sh",
        ),
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_ACTION_PATH: BUDGET_LIBRARY,
          API_BUDGET_FORMAT: "brief",
          RUNNER_TEMP: runnerTemp,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_OUTPUT: outputPath,
          TOKENS: "github-token",
          GITHUB_WORKFLOW_REF:
            "acme/repo/.github/workflows/verify-trigger.yml@refs/heads/main",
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
    const cli = spawnSync(
      process.execPath,
      [path.join(ACTION_DIR, "check-trusted-trigger.mjs")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          TRUSTED_ACTORS_PATH: listPath,
          EVENT_PATH: path.join(dir, "missing.json"),
          GITHUB_OUTPUT: cliOutPath,
        },
      },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(
      parseOutputs(fs.readFileSync(cliOutPath, "utf8")).proceed,
      "false",
    );
    assert.equal(
      parseOutputs(fs.readFileSync(cliOutPath, "utf8")).reason,
      "no-pr",
    );

    const prevExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const rateStopOut = path.join(dir, "rate-stop-out");
      fs.writeFileSync(rateStopOut, "");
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
      const firstRateOut = parseOutputs(fs.readFileSync(rateStopOut, "utf8"));
      assert.equal(firstRateOut.proceed, "false");
      assert.equal(firstRateOut.reason, "read-fault");

      const secondRateStopOut = path.join(dir, "rate-stop-out-2");
      fs.writeFileSync(secondRateStopOut, "");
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
          GITHUB_OUTPUT: secondRateStopOut,
        },
        github: rateLimitGitHub,
      });
      assert.equal(process.exitCode, undefined);
      const secondRateOut = parseOutputs(
        fs.readFileSync(secondRateStopOut, "utf8"),
      );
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
