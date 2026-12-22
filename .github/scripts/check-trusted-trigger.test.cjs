"use strict";

const assert = require("node:assert/strict");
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

const moduleUrl = (name) => pathToFileURL(path.join(ACTION_DIR, name)).href;

const ACTORS = {
  human: { id: 101, kind: "human", login: "owner-user" },
  humanTwo: { id: 102, kind: "human", login: "maintainer-user" },
  lanesApp: { id: 201, kind: "bot", login: "automation-lanes[bot]" },
  deniedBot: { id: 202, kind: "bot", login: "noisy[bot]" },
};

const STRANGER = { id: 999901, type: "User", login: "stranger" };
const MERGE_QUEUE_BOT_ID = 118344674;
const SHA_MAIN = "1".repeat(40);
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
    const cloned = structuredClone(value);
    const link = value?.[Symbol.for("github.link")];
    if (link && cloned !== null && typeof cloned === "object") {
      Object.defineProperty(cloned, Symbol.for("github.link"), { value: link });
    }
    return cloned;
  };
}

test("check-trusted-trigger GraphQL and config app-field resolution and fail-closed errors", async () => {
  const dir = makeTemporaryDirectory("ctt-app-field-");
  const { resolveAppFieldFromConfig, resolveAppFieldFromGraphQL } =
    await import(moduleUrl("app-field.mjs"));
  const { Stop } = await import(moduleUrl("pull-checks.mjs"));

  const jsonPath = path.join(dir, "automation-field-config.json");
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

  const customJsonPath = path.join(dir, "custom-fields.json");
  fs.writeFileSync(
    customJsonPath,
    JSON.stringify({
      issueFields: {
        "Triage status": {
          "field-id": 99990001,
          options: { 11110001: "ready" },
        },
      },
    }),
  );
  assert.deepEqual(
    resolveAppFieldFromConfig(customJsonPath, {
      name: "Triage status",
      option: "ready",
    }),
    { id: "99990001", option: "11110001" },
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
    deniedActorIds = String(ACTORS.deniedBot.id),
    lanesAppId = String(ACTORS.lanesApp.id),
    appLabel = "",
    appFieldName = "Work status",
    appFieldOptionName = "agent-ready",
    botSenderIds = "",
    trustedWorkflowRunPath = "",
    trustedWorkflowRunJob = "",
    trustedWorkflowRunConclusions = "",
    trustedWorkflowRunEvents = "",
    allowSchedule = "",
    triggerRef = "",
    triggerSha = "",
    issueAuthor = "",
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
        DENIED_ACTOR_IDS: deniedActorIds,
        LANES_APP_ID: lanesAppId,
        REQUIRE_PR: "false",
        REQUIRE_KIND: "human",
        APP_LABEL: appLabel,
        APP_FIELD_NAME: appFieldName,
        APP_FIELD_OPTION_NAME: appFieldOptionName,
        BOT_SENDER_IDS: botSenderIds,
        TRUSTED_WORKFLOW_RUN_PATH: trustedWorkflowRunPath,
        TRUSTED_WORKFLOW_RUN_JOB: trustedWorkflowRunJob,
        ...(trustedWorkflowRunConclusions
          ? { TRUSTED_WORKFLOW_RUN_CONCLUSIONS: trustedWorkflowRunConclusions }
          : {}),
        ...(trustedWorkflowRunEvents
          ? { TRUSTED_WORKFLOW_RUN_EVENTS: trustedWorkflowRunEvents }
          : {}),
        ...(allowSchedule ? { ALLOW_SCHEDULE: allowSchedule } : {}),
        ...(triggerRef ? { TRIGGER_REF: triggerRef } : {}),
        ...(triggerSha ? { TRIGGER_SHA: triggerSha } : {}),
        ISSUE_AUTHOR: issueAuthor,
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
      path: ".github/workflows/merge-pull-request.yml",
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
      path: ".github/workflows/merge-pull-request.yml",
      head_branch: "main",
      head_sha: SHA_MAIN,
      conclusion: "success",
    },
  };
  const wrPass = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: wrRoutes,
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    trustedWorkflowRunJob: "Merge",
  });
  assert.equal(wrPass.proceed, "true");

  const wrWrongJob = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: wrRoutes,
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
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

  const deniedAppSender = await runCase({
    eventName: "issues",
    event: {
      action: "field_added",
      sender: { id: ACTORS.lanesApp.id, type: "Bot" },
      issue: { number: 12 },
      issue_field: { id: 48000001 },
      issue_field_value: { option: { id: 84000001 } },
    },
    routes: appRoutes,
    deniedActorIds: `${ACTORS.deniedBot.id},${ACTORS.lanesApp.id}`,
  });
  assert.equal(deniedAppSender.proceed, "false");
  assert.equal(deniedAppSender.reason, "bot-actor");

  const deniedAppRerunner = await runCase({
    eventName: "issues",
    event: {
      action: "labeled",
      sender: { id: ACTORS.lanesApp.id, type: "Bot" },
      label: { name: "agent-ready" },
      issue: { number: 12 },
    },
    appLabel: "agent-ready",
    routes: {
      [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
        id: Number(RUN_ID),
        run_attempt: 1,
        triggering_actor: { id: ACTORS.deniedBot.id },
      },
    },
  });
  assert.equal(deniedAppRerunner.proceed, "false");
  assert.equal(deniedAppRerunner.reason, "untrusted-rerunner");

  const appLabelPass = await runCase({
    eventName: "issues",
    event: {
      action: "labeled",
      sender: { id: ACTORS.lanesApp.id, type: "Bot" },
      label: { name: "agent-ready" },
      issue: { number: 12 },
    },
    appLabel: "agent-ready",
    routes: appRoutes,
  });
  assert.equal(appLabelPass.proceed, "true");

  const deniedActorOut = await runCase({
    eventName: "issues",
    event: {
      action: "opened",
      sender: { id: ACTORS.deniedBot.id, type: "Bot" },
      issue: { number: 12 },
    },
  });
  assert.equal(deniedActorOut.proceed, "false");
  assert.equal(deniedActorOut.reason, "bot-actor");

  const issueAuthorPass = await runCase({
    eventName: "issues",
    event: {
      action: "opened",
      sender: { id: ACTORS.human.id, type: "User" },
      issue: { number: 12, user: { id: ACTORS.human.id } },
    },
    issueAuthor: "true",
  });
  assert.equal(issueAuthorPass.proceed, "true");

  const issueAuthorMismatch = await runCase({
    eventName: "issues",
    event: {
      action: "opened",
      sender: { id: ACTORS.human.id, type: "User" },
      issue: { number: 12, user: { id: ACTORS.humanTwo.id } },
    },
    issueAuthor: "true",
  });
  assert.equal(issueAuthorMismatch.proceed, "false");
  assert.equal(issueAuthorMismatch.reason, "untrusted-actor");

  const page1Body = {
    total_count: 2,
    jobs: [
      { name: "Other / Lint", status: "completed", conclusion: "success" },
    ],
  };
  Object.defineProperty(page1Body, Symbol.for("github.link"), {
    value: `<https://api.github.com/repos/acme/repo/actions/runs/9001/attempts/1/jobs?per_page=100&page=2>; rel="next"`,
  });
  const pagedPass = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: {
      ...wrRoutes,
      "GET /repos/acme/repo/actions/runs/9001/attempts/1/jobs?per_page=100":
        page1Body,
      "GET /repos/acme/repo/actions/runs/9001/attempts/1/jobs?per_page=100&page=2":
        {
          total_count: 2,
          jobs: [
            {
              name: "Merge / Reconcile",
              status: "completed",
              conclusion: "success",
            },
          ],
        },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    trustedWorkflowRunJob: "Merge",
  });
  assert.equal(pagedPass.proceed, "true");

  const truncatedJobs = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: {
      ...wrRoutes,
      "GET /repos/acme/repo/actions/runs/9001/attempts/1/jobs?per_page=100": {
        total_count: 2,
        jobs: [],
      },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    trustedWorkflowRunJob: "Merge",
  });
  assert.equal(truncatedJobs.proceed, "false");
  assert.equal(truncatedJobs.reason, "upstream-job-skipped");

  const tagShadowed = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: {
      ...wrRoutes,
      "GET /repos/acme/repo/git/ref/tags/main": { ref: "refs/tags/main" },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    trustedWorkflowRunJob: "Merge",
  });
  assert.equal(tagShadowed.proceed, "false");
  assert.equal(tagShadowed.reason, "untrusted-actor");

  const divergedCompare = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: {
      ...wrRoutes,
      [`GET /repos/acme/repo/compare/${SHA_MAIN}...${SHA_MAIN}`]: {
        status: "diverged",
      },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    trustedWorkflowRunJob: "Merge",
  });
  assert.equal(divergedCompare.proceed, "false");
  assert.equal(divergedCompare.reason, "untrusted-actor");

  const faultReadOut = await runCase({
    eventName: "workflow_run",
    event: wrEvent,
    routes: {
      "GET /repos/acme/repo/actions/runs/9001": () => {
        throw new GitHubError(502, "bad gateway");
      },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    faultReason: "true",
  });
  assert.equal(faultReadOut.proceed, "false");
  assert.equal(faultReadOut.reason, "read-fault");

  const wrFailedDefaultDenied = await runCase({
    eventName: "workflow_run",
    event: {
      ...wrEvent,
      workflow_run: {
        ...wrEvent.workflow_run,
        conclusion: "failure",
        event: "push",
      },
    },
    routes: {
      ...wrRoutes,
      "GET /repos/acme/repo/actions/runs/9001": {
        ...wrRoutes["GET /repos/acme/repo/actions/runs/9001"],
        conclusion: "failure",
        event: "push",
      },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
  });
  assert.equal(wrFailedDefaultDenied.proceed, "false");
  assert.equal(wrFailedDefaultDenied.reason, "untrusted-actor");

  const wrFailedRoutes = {
    ...wrRoutes,
    "GET /repos/acme/repo/actions/runs/9001": {
      ...wrRoutes["GET /repos/acme/repo/actions/runs/9001"],
      path: ".github/workflows/nightly-evals.yml",
      conclusion: "failure",
      event: "push",
    },
    "GET /repos/acme/repo/actions/runs/9001/attempts/1/jobs?per_page=100": {
      jobs: [
        { name: "Eval / Suite", status: "completed", conclusion: "failure" },
      ],
    },
  };
  const wrFailedEvent = {
    repository: { default_branch: "main" },
    workflow_run: {
      ...wrEvent.workflow_run,
      path: ".github/workflows/nightly-evals.yml",
      conclusion: "failure",
      event: "push",
    },
  };
  const wrFailedAdmitted = await runCase({
    eventName: "workflow_run",
    event: wrFailedEvent,
    routes: wrFailedRoutes,
    trustedWorkflowRunPath:
      ".github/workflows/pr-require-checks.yml, .github/workflows/nightly-evals.yml",
    trustedWorkflowRunJob: "Eval",
    trustedWorkflowRunConclusions: "failure timed_out",
    trustedWorkflowRunEvents: "push workflow_dispatch",
  });
  assert.equal(wrFailedAdmitted.proceed, "true");

  const wrFailedWrongEvent = await runCase({
    eventName: "workflow_run",
    event: wrFailedEvent,
    routes: wrFailedRoutes,
    trustedWorkflowRunPath: ".github/workflows/nightly-evals.yml",
    trustedWorkflowRunConclusions: "failure",
    trustedWorkflowRunEvents: "schedule workflow_dispatch",
  });
  assert.equal(wrFailedWrongEvent.proceed, "false");
  assert.equal(wrFailedWrongEvent.reason, "untrusted-actor");

  const wrFailedForkDenied = await runCase({
    eventName: "workflow_run",
    event: {
      ...wrFailedEvent,
      workflow_run: {
        ...wrFailedEvent.workflow_run,
        head_repository: { full_name: "fork/repo" },
      },
    },
    routes: wrFailedRoutes,
    trustedWorkflowRunPath: ".github/workflows/nightly-evals.yml",
    trustedWorkflowRunConclusions: "failure",
  });
  assert.equal(wrFailedForkDenied.proceed, "false");
  assert.equal(wrFailedForkDenied.reason, "untrusted-actor");

  const wrInvalidConclusion = await runCase({
    eventName: "workflow_run",
    event: wrFailedEvent,
    routes: wrFailedRoutes,
    trustedWorkflowRunPath: ".github/workflows/nightly-evals.yml",
    trustedWorkflowRunConclusions: "bogus",
  });
  assert.equal(wrInvalidConclusion.proceed, "false");
  assert.equal(wrInvalidConclusion.reason, "untrusted-actor");

  const schedEvent = {
    repository: { full_name: "acme/repo", default_branch: "main" },
  };
  const schedRoutes = {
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
  const schedDefaultDenied = await runCase({
    eventName: "schedule",
    event: schedEvent,
    routes: schedRoutes,
    triggerRef: "refs/heads/main",
    triggerSha: SHA_MAIN,
  });
  assert.equal(schedDefaultDenied.proceed, "false");
  assert.equal(schedDefaultDenied.reason, "no-pr");

  const schedDivergedSha = await runCase({
    eventName: "schedule",
    event: schedEvent,
    routes: {
      ...schedRoutes,
      [`GET /repos/acme/repo/compare/${SHA_MAIN}...${SHA_MAIN}`]: {
        status: "diverged",
      },
    },
    allowSchedule: "true",
    triggerRef: "refs/heads/main",
    triggerSha: SHA_MAIN,
  });
  assert.equal(schedDivergedSha.proceed, "false");
  assert.equal(schedDivergedSha.reason, "untrusted-actor");

  const schedAllowed = await runCase({
    eventName: "schedule",
    event: schedEvent,
    routes: schedRoutes,
    allowSchedule: "true",
    triggerRef: "refs/heads/main",
    triggerSha: SHA_MAIN,
  });
  assert.equal(schedAllowed.proceed, "true");

  const schedNonDefaultRef = await runCase({
    eventName: "schedule",
    event: schedEvent,
    routes: schedRoutes,
    allowSchedule: "true",
    triggerRef: "refs/heads/feature",
    triggerSha: SHA_MAIN,
  });
  assert.equal(schedNonDefaultRef.proceed, "false");
  assert.equal(schedNonDefaultRef.reason, "untrusted-actor");

  const schedUntrustedRerunner = await runCase({
    eventName: "schedule",
    event: schedEvent,
    routes: {
      ...schedRoutes,
      [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
        id: Number(RUN_ID),
        run_attempt: 2,
        triggering_actor: { id: STRANGER.id },
      },
    },
    allowSchedule: "true",
    triggerRef: "refs/heads/main",
    triggerSha: SHA_MAIN,
    runAttempt: "2",
  });
  assert.equal(schedUntrustedRerunner.proceed, "false");
  assert.equal(schedUntrustedRerunner.reason, "untrusted-rerunner");

  const queueBranch = `gh-readonly-queue/main/pr-7-${SHA_MAIN}`;
  const ownRun = (actorId, attempt) => ({
    [`GET /repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: attempt,
      triggering_actor: { id: actorId },
    },
  });
  const scheduledCase = {
    eventName: "schedule",
    event: schedEvent,
    allowSchedule: "true",
    triggerRef: "refs/heads/main",
    triggerSha: SHA_MAIN,
  };
  const workflowRunCase = (upstream = {}) => ({
    eventName: "workflow_run",
    event: {
      ...wrEvent,
      workflow_run: { ...wrEvent.workflow_run, ...upstream },
    },
    upstreamRoutes: {
      ...wrRoutes,
      "GET /repos/acme/repo/actions/runs/9001": {
        ...wrRoutes["GET /repos/acme/repo/actions/runs/9001"],
        ...upstream,
      },
    },
    trustedWorkflowRunPath: ".github/workflows/merge-pull-request.yml",
    trustedWorkflowRunJob: "Merge",
  });
  for (const [name, input, expected, actorId = MERGE_QUEUE_BOT_ID] of [
    ["schedule, first attempt", scheduledCase, "ok"],
    ["workflow_run, first attempt", workflowRunCase(), "ok"],
    [
      "schedule, second attempt",
      { ...scheduledCase, runAttempt: "2" },
      "untrusted-rerunner",
    ],
    [
      "workflow_run, second attempt",
      { ...workflowRunCase(), runAttempt: "2" },
      "untrusted-rerunner",
    ],
    [
      "schedule, queue branch",
      { ...scheduledCase, triggerRef: `refs/heads/${queueBranch}` },
      "untrusted-actor",
    ],
    [
      "workflow_run, queue branch",
      workflowRunCase({ head_branch: queueBranch }),
      "untrusted-actor",
    ],
    [
      "workflow_run, fork",
      workflowRunCase({ head_repository: { full_name: "fork/repo" } }),
      "untrusted-actor",
    ],
    [
      "schedule, denied id",
      { ...scheduledCase, deniedActorIds: String(MERGE_QUEUE_BOT_ID) },
      "untrusted-rerunner",
    ],
    [
      "workflow_dispatch",
      {
        eventName: "workflow_dispatch",
        event: { sender: { id: MERGE_QUEUE_BOT_ID, type: "Bot" } },
      },
      "untrusted-actor",
    ],
    [
      "schedule, unknown actor",
      scheduledCase,
      "untrusted-rerunner",
      STRANGER.id,
    ],
    [
      "workflow_run, unknown actor",
      workflowRunCase(),
      "untrusted-rerunner",
      STRANGER.id,
    ],
  ]) {
    const { upstreamRoutes = schedRoutes, ...options } = input;
    const out = await runCase({
      ...options,
      routes: {
        ...upstreamRoutes,
        ...ownRun(actorId, Number(options.runAttempt ?? "1")),
      },
    });
    assert.equal(out.reason, expected, name);
    assert.equal(out.proceed, String(expected === "ok"), name);
  }
});

test("verify-trigger.yml switch script handles expected values, opt-ins, and opt-outs", () => {
  const { execFileSync } = require("node:child_process");
  const { parseWorkflow } = require("./workflow-yaml.cjs");
  const dir = makeTemporaryDirectory("verify-trigger-switches-");
  const wf = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/verify-trigger.yml"),
      "utf8",
    ),
  );
  const step = wf.jobs["verify-trigger"].steps.find(
    (item) => item.id === "switches",
  );
  assert.equal(step?.uses, "$/.github/actions/check-kill-switch");
  const scriptPath = path.join(
    __dirname,
    "../actions/check-kill-switch/evaluate.sh",
  );

  function evalSwitches(extraEnv) {
    const outPath = path.join(dir, `out-${Math.random()}`);
    const sumPath = path.join(dir, `sum-${Math.random()}`);
    fs.writeFileSync(outPath, "");
    fs.writeFileSync(sumPath, "");
    execFileSync("bash", [scriptPath], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: outPath,
        GITHUB_STEP_SUMMARY: sumPath,
        GATE_PROCEED: "true",
        GATE_REASON: "ok",
        ORG_ON: "true",
        REPO_ON: "true",
        SWITCH_NAME: "",
        SWITCH_EXPECTED: "",
        NAMED_VAR: "",
        METERED_ON: "",
        ...extraEnv,
      },
    });
    const summary = fs.readFileSync(sumPath, "utf8");
    assert.match(summary, /^### Verify Trigger$/mu);
    return Object.fromEntries(
      fs
        .readFileSync(outPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split("=")),
    );
  }

  assert.deepEqual(
    evalSwitches({
      SWITCH_NAME: "CLAUDE_EVALS_DISABLED",
      SWITCH_EXPECTED: "false",
      NAMED_VAR: "false",
    }),
    {
      proceed: "true",
      reason: "ok",
      "switch-enabled": "true",
      "trigger-trusted": "true",
    },
  );
  assert.deepEqual(
    evalSwitches({
      SWITCH_NAME: "CLAUDE_EVALS_DISABLED",
      SWITCH_EXPECTED: "false",
      NAMED_VAR: "true",
    }),
    {
      proceed: "false",
      reason: "switch-disabled",
      "switch-enabled": "false",
      "trigger-trusted": "true",
    },
  );
  assert.deepEqual(
    evalSwitches({
      SWITCH_NAME: "METERED_API_KEYS_ENABLED",
      METERED_ON: "true",
    }),
    {
      proceed: "true",
      reason: "ok",
      "switch-enabled": "true",
      "trigger-trusted": "true",
    },
  );
  assert.deepEqual(
    evalSwitches({
      SWITCH_NAME: "METERED_API_KEYS_ENABLED",
    }),
    {
      proceed: "false",
      reason: "switch-disabled",
      "switch-enabled": "false",
      "trigger-trusted": "true",
    },
  );
  assert.deepEqual(
    evalSwitches({
      SWITCH_NAME: "FEATURE_X_ENABLED",
      NAMED_VAR: "true",
    }),
    {
      proceed: "true",
      reason: "ok",
      "switch-enabled": "true",
      "trigger-trusted": "true",
    },
  );
  assert.deepEqual(
    evalSwitches({
      REPO_ON: "",
    }),
    {
      proceed: "false",
      reason: "automation-lanes-disabled",
      "switch-enabled": "false",
      "trigger-trusted": "true",
    },
  );
  assert.deepEqual(
    evalSwitches({
      GATE_PROCEED: "false",
      GATE_REASON: "untrusted-actor",
      ORG_ON: "false",
      REPO_ON: "false",
    }),
    {
      proceed: "false",
      reason: "untrusted-actor",
      "switch-enabled": "false",
      "trigger-trusted": "false",
    },
  );
  assert.deepEqual(
    evalSwitches({
      GATE_PROCEED: "false",
      GATE_REASON: "untrusted-actor",
      SWITCH_NAME: "CLAUDE_EVALS_DISABLED",
      SWITCH_EXPECTED: "false",
      NAMED_VAR: "false",
    }),
    {
      proceed: "false",
      reason: "untrusted-actor",
      "switch-enabled": "true",
      "trigger-trusted": "false",
    },
  );
});

test("loadAutomationTriggerDefaults defaults to automation.json when config-path is omitted and honors explicit empty opt-out", async () => {
  const { loadAutomationTriggerDefaults, resolveTrustedTriggerEnv } =
    await import(moduleUrl("check-trusted-trigger.mjs"));
  const workspace = makeTemporaryDirectory("trigger-default-config-");
  try {
    fs.writeFileSync(
      path.join(workspace, "automation.json"),
      JSON.stringify({
        triggers: {
          switchName: "AUTOMATION_REVIEWS_ENABLED",
          switchExpectedValue: "true",
        },
      }),
    );

    const defaults = loadAutomationTriggerDefaults({
      GITHUB_WORKSPACE: workspace,
    });
    assert.equal(defaults["switch-name"], "AUTOMATION_REVIEWS_ENABLED");
    assert.equal(defaults["switch-expected-value"], "true");

    const resolved = resolveTrustedTriggerEnv({
      GITHUB_WORKSPACE: workspace,
    });
    assert.equal(
      resolved.VERIFY_TRIGGER_SWITCH_NAME,
      "AUTOMATION_REVIEWS_ENABLED",
    );
    assert.equal(resolved.VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE, "true");

    const optedOut = loadAutomationTriggerDefaults({
      GITHUB_WORKSPACE: workspace,
      OPTIONS_JSON: JSON.stringify({ "config-path": "" }),
    });
    assert.deepEqual(optedOut, {});
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
