"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ACTIONS = path.join(__dirname, "..", "actions");
const HUMAN = 101;
const LANES_APP = 201;
const DENIED = 202;
const RUN_ID = "50000001";
const FIELD_OPTIONS = { "app-field-name": "Work status", "app-field-option-name": "agent-ready" };
const FIELD_EVENT = {
  action: "field_added",
  sender: { id: LANES_APP, type: "Bot" },
  issue: { number: 12 },
  issue_field: { id: 48000001 },
  issue_field_value: { option: { id: 84000001 } },
  repository: { default_branch: "main" },
};
const ISSUE_FIELDS = {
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
};

async function runMain({ event, rerunner, env = {}, remoteConfig = {} }) {
  const { main } = await import(
    pathToFileURL(path.join(ACTIONS, "check-trusted-trigger", "check-trusted-trigger.mjs")).href
  );
  const dir = makeTemporaryDirectory("ctt-options-");
  const at = (name) => path.join(dir, name);
  fs.writeFileSync(at("event.json"), JSON.stringify(event));
  fs.writeFileSync(at("output"), "");
  fs.writeFileSync(
    at("trusted-actors.json"),
    JSON.stringify({
      version: 1,
      actors: [
        { id: HUMAN, kind: "human", login: "owner-user" },
        { id: LANES_APP, kind: "bot", login: "automation-lanes[bot]" },
        { id: DENIED, kind: "bot", login: "noisy[bot]" },
      ],
    }),
  );
  const answers = {
    [`/repos/acme/repo/actions/runs/${RUN_ID}`]: {
      id: Number(RUN_ID),
      run_attempt: 1,
      triggering_actor: { id: rerunner },
    },
    "/graphql": ISSUE_FIELDS,
    "/repos/acme/repo/contents/automation.json?ref=main": remoteConfig,
  };
  await main({
    env: {
      EVENT_NAME: "issues",
      EVENT_PATH: at("event.json"),
      REPOSITORY: "acme/repo",
      TRUSTED_ACTORS_PATH: at("trusted-actors.json"),
      DENIED_ACTOR_IDS: String(DENIED),
      LANES_APP_ID: String(LANES_APP),
      REQUIRE_PR: "false",
      REQUIRE_KIND: "human",
      GITHUB_RUN_ID: RUN_ID,
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: at("output"),
      ...env,
    },
    github: async (_method, apiPath) => structuredClone(answers[apiPath]),
  });
  return /^reason<<.+\n(.*)$/mu.exec(fs.readFileSync(at("output"), "utf8"))[1];
}

test("the app field name resolves from options-json, payload-file, automation.json, and the remote config", async () => {
  const dir = makeTemporaryDirectory("ctt-options-source-");
  const payload = path.join(dir, "payload.json");
  fs.writeFileSync(payload, JSON.stringify(FIELD_OPTIONS));
  const config = { triggers: FIELD_OPTIONS };
  fs.writeFileSync(path.join(dir, "automation.json"), JSON.stringify(config));
  const field = { event: FIELD_EVENT, rerunner: LANES_APP };

  assert.equal(
    await runMain({ ...field, env: { OPTIONS_JSON: JSON.stringify(FIELD_OPTIONS) } }),
    "ok",
  );
  assert.equal(await runMain({ ...field, env: { OPTIONS_PAYLOAD_FILE: payload } }), "ok");
  assert.equal(await runMain({ ...field, env: { GITHUB_WORKSPACE: dir } }), "ok");
  assert.equal(await runMain({ ...field, remoteConfig: config }), "ok");
  assert.equal(await runMain(field), "untrusted-actor");
  assert.equal(
    await runMain({
      ...field,
      remoteConfig: config,
      env: { OPTIONS_JSON: JSON.stringify({ "app-field-option-name": "other" }) },
    }),
    "list-unreadable",
  );
});

test("a whitespace-only app field variable falls through to the configured option", async () => {
  const field = { event: FIELD_EVENT, rerunner: LANES_APP };
  const OPTIONS_JSON = JSON.stringify(FIELD_OPTIONS);
  const blankName = { APP_FIELD_NAME: " " };
  const blankOption = { APP_FIELD_OPTION_NAME: "\t " };

  assert.equal(await runMain({ ...field, env: { OPTIONS_JSON, ...blankName } }), "ok");
  assert.equal(await runMain({ ...field, env: { OPTIONS_JSON, ...blankOption } }), "ok");
  assert.equal(
    await runMain({
      ...field,
      remoteConfig: { triggers: FIELD_OPTIONS },
      env: { ...blankName, ...blankOption },
    }),
    "ok",
  );
  assert.equal(
    await runMain({ ...field, env: { ...blankName, ...blankOption } }),
    "untrusted-actor",
  );
});

test("a lanes App field event admits a human re-runner and refuses denied and unknown ones", async () => {
  const field = { event: FIELD_EVENT, env: { OPTIONS_JSON: JSON.stringify(FIELD_OPTIONS) } };
  assert.equal(await runMain({ ...field, rerunner: HUMAN }), "ok");
  assert.equal(await runMain({ ...field, rerunner: DENIED }), "untrusted-rerunner");
  assert.equal(await runMain({ ...field, rerunner: 999901 }), "untrusted-rerunner");
});

test("a push checks only who started the run, not the sender", async () => {
  const push = (rerunner, extra = {}) =>
    runMain({
      event: { sender: { id: DENIED, type: "Bot" } },
      rerunner,
      env: { EVENT_NAME: "push", ...extra },
    });
  assert.equal(await push(HUMAN), "ok");
  assert.equal(await push(DENIED), "untrusted-rerunner");
  assert.equal(await push(LANES_APP), "untrusted-rerunner");
  assert.equal(await push(LANES_APP, { REQUIRE_KIND: "" }), "ok");
  assert.equal(
    await push(DENIED, { BOT_SENDER_IDS: String(DENIED), DENIED_ACTOR_IDS: "" }),
    "untrusted-rerunner",
  );
});

test("a person and the lanes App may start a build with the label, and nobody else", async () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "..", "workflows", "_automation-work-implement.yml"),
    "utf8",
  );
  const { jobs } = parseWorkflow(workflow);
  const added = (id, name = "run:implement") => {
    const event = { action: "labeled", sender: { id }, issue: { number: 12 }, label: { name } };
    const OPTIONS_JSON = evaluate(jobs["verify-trigger"].with["options-json"], {
      github: { event },
    });
    return runMain({ event, rerunner: id, env: { OPTIONS_JSON } });
  };
  assert.equal(await added(HUMAN), "ok");
  assert.equal(await added(LANES_APP), "ok");
  assert.equal(await added(999901), "untrusted-actor");
  assert.equal(await added(DENIED), "bot-actor");
  assert.equal(await added(HUMAN, "bug"), "unmatched-trigger");
  assert.equal(await added(LANES_APP, "bug"), "bot-actor");
});
