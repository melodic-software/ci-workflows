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
const REPORT_ACTION = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "report-api-budget",
);

const moduleUrl = (name) => pathToFileURL(path.join(ACTION_DIR, name)).href;

const ACTORS = {
  human: { id: 101, kind: "human", login: "owner-user" },
  humanTwo: { id: 102, kind: "human", login: "maintainer-user" },
  lanesApp: { id: 201, kind: "bot", login: "automation-lanes[bot]" },
  deniedBot: { id: 202, kind: "bot", login: "noisy[bot]" },
};

const STRANGER = { id: 999901, type: "User", login: "stranger" };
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

test("check-trusted-trigger GraphQL and config app-field resolution and fail-closed errors", async () => {
  const dir = makeTemporaryDirectory("ctt-app-field-");
  const { resolveAppFieldFromConfig, resolveAppFieldFromGraphQL } =
    await import(moduleUrl("app-field.mjs"));
  const { Stop } = await import(moduleUrl("pull-checks.mjs"));

  const jsonPath = path.join(dir, "lane-config.json");
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({
      issueStatus: {
        "field-id": 44444444,
        options: { 55555555: "agent-ready", 66666666: "needs-human" },
      },
    }),
  );
  assert.deepEqual(
    resolveAppFieldFromConfig(jsonPath, {
      name: "Work status",
      option: "agent-ready",
    }),
    { id: "44444444", option: "55555555" },
  );

  const yamlPath = path.join(dir, "pr-pipeline.yaml");
  fs.writeFileSync(
    yamlPath,
    "models:\n  issue-status:\n    field-id: 44444444\n    options:\n      55555555: agent-ready\n",
  );
  assert.deepEqual(
    resolveAppFieldFromConfig(yamlPath, {
      name: "Work status",
      option: "agent-ready",
    }),
    { id: "44444444", option: "55555555" },
  );

  assert.throws(
    () =>
      resolveAppFieldFromConfig(jsonPath, {
        name: "Other",
        option: "agent-ready",
      }),
    (err) => err instanceof Stop && err.reason === "list-unreadable",
  );

  const github = createFakeGitHub({
    "POST /graphql": {
      data: {
        repository: {
          issueFields: {
            nodes: [
              { __typename: "IssueFieldText", name: "Notes" },
              {
                __typename: "IssueFieldSingleSelect",
                fullDatabaseId: "77777777",
                name: "Work status",
                options: [{ fullDatabaseId: "88888888", name: "agent-ready" }],
              },
            ],
          },
        },
      },
    },
  });
  assert.deepEqual(
    await resolveAppFieldFromGraphQL(github, "acme/repo", {
      name: "Work status",
      option: "agent-ready",
    }),
    { id: "77777777", option: "88888888" },
  );

  const failingGithub = createFakeGitHub({
    "POST /graphql": () => {
      const err = new Error("502 Bad Gateway");
      err.name = "GitHubError";
      err.status = 502;
      throw err;
    },
  });
  await assert.rejects(
    () =>
      resolveAppFieldFromGraphQL(failingGithub, "acme/repo", {
        name: "Work status",
        option: "agent-ready",
      }),
    (err) =>
      err instanceof Stop &&
      err.reason === "list-unreadable" &&
      err.fault === true,
  );
});

test("evaluateActors admits human, app field_added via GraphQL, bot-sender attempt 1, and trusted workflow_run; rejects strangers/bots", async () => {
  const dir = makeTemporaryDirectory("ctt-actors-");
  const listPath = makeListFile(dir);
  const { GitHubError } = await import(moduleUrl("github-client.mjs"));
  const { loadTrustedList, main } = await import(
    moduleUrl("check-trusted-trigger.mjs")
  );
  loadTrustedList(listPath);

  const baseRoutes = {
    [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: 1,
      triggering_actor: { id: ACTORS.human.id },
    },
  };

  async function runCase({
    eventName,
    event,
    routes = baseRoutes,
    lanesAppId = String(ACTORS.lanesApp.id),
    appFieldName = "Work status",
    appFieldOptionName = "agent-ready",
    botSenderIds = "",
    trustedWorkflowRunPath = "",
    trustedWorkflowRunJob = "",
    runAttempt = "1",
    faultReason = "",
  }) {
    const eventPath = path.join(dir, `event-${Math.random()}.json`);
    const outputPath = path.join(dir, `out-${Math.random()}`);
    fs.writeFileSync(eventPath, JSON.stringify(event));
    fs.writeFileSync(outputPath, "");
    await main({
      env: {
        EVENT_NAME: eventName,
        EVENT_PATH: eventPath,
        REPOSITORY: "acme/repo",
        TRUSTED_ACTORS_PATH: listPath,
        DENIED_ACTOR_IDS: String(ACTORS.deniedBot.id),
        LANES_APP_ID: lanesAppId,
        REQUIRE_PR: "false",
        REQUIRE_KIND: "human",
        APP_FIELD_NAME: appFieldName,
        APP_FIELD_OPTION_NAME: appFieldOptionName,
        BOT_SENDER_IDS: botSenderIds,
        TRUSTED_WORKFLOW_RUN_PATH: trustedWorkflowRunPath,
        TRUSTED_WORKFLOW_RUN_JOB: trustedWorkflowRunJob,
        FAULT_REASON: faultReason,
        GITHUB_RUN_ID: RUN_ID,
        GITHUB_RUN_ATTEMPT: runAttempt,
        GITHUB_OUTPUT: outputPath,
      },
      github: createFakeGitHub(routes, { GitHubError }),
    });
    return parseOutputs(fs.readFileSync(outputPath, "utf8"));
  }

  const humanOut = await runCase({
    eventName: "issues",
    event: {
      action: "field_added",
      sender: { id: ACTORS.human.id, type: "User" },
      issue: { number: 12 },
    },
  });
  assert.equal(humanOut.proceed, "true");
  assert.equal(humanOut.reason, "ok");

  const appRoutes = {
    [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: 1,
      triggering_actor: { id: ACTORS.lanesApp.id },
    },
    "POST /graphql": {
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
                  { fullDatabaseId: "84000002", name: "needs-human" },
                ],
              },
            ],
          },
        },
      },
    },
  };
  const appPass = await runCase({
    eventName: "issues",
    event: {
      action: "field_added",
      sender: { id: ACTORS.lanesApp.id, type: "Bot" },
      issue: { number: 12 },
      issue_field: { id: 48000001 },
      issue_field_value: { option: { id: 84000001 } },
    },
    routes: appRoutes,
  });
  assert.equal(appPass.proceed, "true");

  const appWrongOpt = await runCase({
    eventName: "issues",
    event: {
      action: "field_added",
      sender: { id: ACTORS.lanesApp.id, type: "Bot" },
      issue: { number: 12 },
      issue_field: { id: 48000001 },
      issue_field_value: { option: { id: 84000002 } },
    },
    routes: appRoutes,
  });
  assert.equal(appWrongOpt.proceed, "false");
  assert.equal(appWrongOpt.reason, "bot-actor");

  const strangerOut = await runCase({
    eventName: "issues",
    event: {
      action: "field_added",
      sender: STRANGER,
      issue: { number: 12 },
    },
  });
  assert.equal(strangerOut.proceed, "false");
  assert.equal(strangerOut.reason, "untrusted-actor");

  const wrRoutes = {
    "GET /repos/acme/repo/actions/runs/9001": {
      id: 9001,
      repository: { full_name: "acme/repo" },
      head_repository: { full_name: "acme/repo" },
      path: ".github/workflows/factory-pr-pipeline-merge.yml",
      head_branch: "main",
      head_sha: SHA_MAIN,
      run_attempt: 1,
      conclusion: "success",
    },
    "GET /repos/acme/repo/actions/runs/9001/attempts/1/jobs?per_page=100": {
      jobs: [
        {
          name: "Merge / Reconcile Merge",
          status: "completed",
          conclusion: "success",
        },
        { name: "Merge / Cleanup", status: "completed", conclusion: "skipped" },
      ],
    },
    "GET /repos/acme/repo/git/ref/heads/main": {
      ref: "refs/heads/main",
      object: { sha: SHA_MAIN },
    },
    [`GET /repos/acme/repo/compare/${SHA_MAIN}...${SHA_MAIN}`]: {
      status: "identical",
    },
    [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: 1,
      triggering_actor: { id: 41898282 },
    },
  };
  const wrEvent = {
    repository: { default_branch: "main" },
    workflow_run: {
      id: 9001,
      run_attempt: 1,
      repository: { full_name: "acme/repo" },
      head_repository: { full_name: "acme/repo" },
      path: ".github/workflows/factory-pr-pipeline-merge.yml",
      head_branch: "main",
      head_sha: SHA_MAIN,
      conclusion: "success",
    },
  };
  const wrPass = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: wrRoutes,
    trustedWorkflowRunPath: ".github/workflows/factory-pr-pipeline-merge.yml",
    trustedWorkflowRunJob: "Merge",
  });
  assert.equal(wrPass.proceed, "true");

  const wrWrongJob = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: wrRoutes,
    trustedWorkflowRunPath: ".github/workflows/factory-pr-pipeline-merge.yml",
    trustedWorkflowRunJob: "NonExistentJob",
  });
  assert.equal(wrWrongJob.proceed, "false");
  assert.equal(wrWrongJob.reason, "upstream-job-skipped");

  const botAttempt1 = await runCase({
    eventName: "issues",
    event: {
      action: "opened",
      sender: { id: 41898282, type: "Bot" },
      issue: { number: 7 },
    },
    botSenderIds: "41898282",
    routes: {
      [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
        id: Number(RUN_ID),
        run_attempt: 1,
        triggering_actor: { id: 41898282 },
      },
    },
  });
  assert.equal(botAttempt1.proceed, "true");

  const botAttempt2 = await runCase({
    eventName: "issues",
    event: {
      action: "opened",
      sender: { id: 41898282, type: "Bot" },
      issue: { number: 7 },
    },
    botSenderIds: "41898282",
    runAttempt: "2",
    routes: {
      [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
        id: Number(RUN_ID),
        run_attempt: 2,
        triggering_actor: { id: 41898282 },
      },
    },
  });
  assert.equal(botAttempt2.proceed, "false");
  assert.equal(botAttempt2.reason, "untrusted-rerunner");
});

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
            "GET /repos/acme/repo/git/ref/heads/feat%2Fx": {
              object: { sha: SHA_MAIN },
            },
          },
          { GitHubError },
        ),
      }),
    (e) => e.reason === "head-lag",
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
      [path.join(REPORT_ACTION, "report.sh")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_ACTION_PATH: REPORT_ACTION,
          RUNNER_TEMP: runnerTemp,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_OUTPUT: outputPath,
          TOKENS: "github-token",
          GITHUB_WORKFLOW_REF:
            "acme/repo/.github/workflows/_factory-gate.yml@refs/heads/main",
          GITHUB_JOB: "verify-trigger",
          GITHUB_RUN_ID: RUN_ID,
          GITHUB_RUN_ATTEMPT: "1",
        },
      },
    );
    assert.equal(reportOut.status, 0, reportOut.stderr);
    assert.match(
      reportOut.stdout,
      /::notice title=api-calls::github-token=2 not-modified=0 graphql=1/u,
    );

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
  } finally {
    if (prevRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = prevRunnerTemp;
    if (prevBudgetToken === undefined) delete process.env.API_BUDGET_TOKEN;
    else process.env.API_BUDGET_TOKEN = prevBudgetToken;
  }
});
