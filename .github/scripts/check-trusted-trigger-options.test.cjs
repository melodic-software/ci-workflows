"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const ACTIONS = path.join(__dirname, "..", "actions");
const HUMAN = 101;
const LANES_APP = 201;
const DENIED = 202;
const RUN_ID = "50000001";
const LABEL_OPTIONS = { "app-label": "run:implement" };
const labelEvent = (id, name = "run:implement") => ({
  action: "labeled",
  sender: { id },
  issue: { number: 12 },
  label: { name },
  repository: { default_branch: "main" },
});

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

for (const key of [
  "app-field-id",
  "app-field-option",
  "app-field-name",
  "app-field-option-name",
  "app-field-config",
]) {
  test(`a start that passes the removed option ${key} is refused from every source`, async () => {
    const dir = makeTemporaryDirectory("ctt-options-source-");
    const payload = path.join(dir, "payload.json");
    const sourcesOf = (options) => {
      const config = { triggers: options };
      fs.writeFileSync(payload, JSON.stringify(options));
      fs.writeFileSync(path.join(dir, "automation.json"), JSON.stringify(config));
      return [
        { env: { OPTIONS_JSON: JSON.stringify(options) } },
        { env: { OPTIONS_PAYLOAD_FILE: payload } },
        { env: { GITHUB_WORKSPACE: dir } },
        { remoteConfig: config },
      ];
    };
    const reasonsFor = async (options) => {
      const reasons = [];
      for (const source of sourcesOf(options)) {
        reasons.push(await runMain({ event: labelEvent(HUMAN), rerunner: HUMAN, ...source }));
      }
      return reasons;
    };
    assert.deepEqual(await reasonsFor(LABEL_OPTIONS), Array(4).fill("ok"));
    assert.deepEqual(
      await reasonsFor({ ...LABEL_OPTIONS, [key]: "48000001" }),
      Array(4).fill("list-unreadable"),
    );
  });
}

test("an option name in camel case is understood only in automation.json", async () => {
  const start = { event: labelEvent(HUMAN, "bug"), rerunner: HUMAN };
  const options = { appLabel: "run:implement" };
  assert.equal(
    await runMain({ ...start, remoteConfig: { triggers: options } }),
    "unmatched-trigger",
  );
  assert.equal(
    await runMain({ ...start, env: { OPTIONS_JSON: JSON.stringify(options) } }),
    "list-unreadable",
  );
});

test("an added issue field starts nothing, with and without a label option", async () => {
  const added = (id, env) => {
    const event = {
      action: "field_added",
      sender: { id, type: id === HUMAN ? "User" : "Bot" },
      issue: { number: 12 },
      label: { name: "run:implement" },
      issue_field: { id: 48000001 },
      issue_field_value: { option: { id: 84000001 } },
    };
    return runMain({ event, rerunner: id, env });
  };
  const withLabel = { OPTIONS_JSON: JSON.stringify(LABEL_OPTIONS) };
  const listedApp = { BOT_SENDER_IDS: String(LANES_APP) };
  assert.equal(await added(HUMAN, {}), "unmatched-trigger");
  assert.equal(await added(HUMAN, withLabel), "unmatched-trigger");
  assert.equal(await added(LANES_APP, listedApp), "unmatched-trigger");
  assert.equal(await added(LANES_APP, { REQUIRE_KIND: "" }), "unmatched-trigger");
  assert.equal(await added(LANES_APP, withLabel), "bot-actor");
  assert.equal(await added(999901, withLabel), "untrusted-actor");
});

test("a lanes App label event admits a human re-runner and refuses denied and unknown ones", async () => {
  const start = {
    event: labelEvent(LANES_APP),
    env: { OPTIONS_JSON: JSON.stringify(LABEL_OPTIONS) },
  };
  assert.equal(await runMain({ ...start, rerunner: HUMAN }), "ok");
  assert.equal(await runMain({ ...start, rerunner: DENIED }), "untrusted-rerunner");
  assert.equal(await runMain({ ...start, rerunner: 999901 }), "untrusted-rerunner");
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
  const OPTIONS_JSON = JSON.stringify(LABEL_OPTIONS);
  const added = (id, name) =>
    runMain({ event: labelEvent(id, name), rerunner: id, env: { OPTIONS_JSON } });
  assert.equal(await added(HUMAN), "ok");
  assert.equal(await added(LANES_APP), "ok");
  assert.equal(await added(999901), "untrusted-actor");
  assert.equal(await added(DENIED), "bot-actor");
  assert.equal(await added(HUMAN, "bug"), "unmatched-trigger");
  assert.equal(await added(LANES_APP, "bug"), "bot-actor");
});
