"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeListFile, moduleUrl, parseOutputs } = require("./check-trusted-trigger-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO = "acme/repo";
const HUMAN = { id: 101 };
const STRANGER = { id: 999 };
const DENIED = { id: 203 };
const [HEAD, BASE] = ["2".repeat(40), "1".repeat(40)];

const pull = (over = {}) => ({
  number: 42,
  user: HUMAN,
  head: { ref: "topic", sha: HEAD, repo: { full_name: REPO } },
  base: { ref: "main", sha: BASE },
  ...over,
});

async function evaluate({ event = {}, runner = HUMAN, ...options } = {}) {
  const { evaluateTrigger } = await import(moduleUrl("check-trusted-trigger.mjs"));
  return evaluateTrigger({
    eventName: "pull_request",
    repository: REPO,
    list: { ids: new Set([HUMAN.id]), humans: new Set([HUMAN.id]), logins: new Map() },
    deniedIds: new Set([DENIED.id]),
    runId: "5",
    runAttempt: "1",
    github: async () => ({ id: 5, run_attempt: 1, triggering_actor: runner }),
    event: {
      sender: HUMAN,
      repository: { default_branch: "main" },
      pull_request: pull(),
      ...event,
    },
    ...options,
  });
}

test("a pull request of a trusted person proceeds with its own refs", async () => {
  assert.deepEqual(await evaluate(), {
    proceed: "true",
    reason: "ok",
    "pr-number": "42",
    "head-ref": "topic",
    "head-sha": HEAD,
    "base-sha": BASE,
    "pr-base-sha": BASE,
  });
});

const withHead = (over) => ({
  event: { pull_request: pull({ head: { ...pull().head, ...over } }) },
});
const refusals = [
  ["a repository without an owner", { repository: "repo" }, "no-pr"],
  ["an unknown kind", { requireKind: "bot" }, "no-pr"],
  ["an unknown require-pr value", { requirePr: "maybe" }, "no-pr"],
  ["an event without a pull request", { event: { pull_request: undefined } }, "no-pr"],
  ["a dispatch without a number", { eventName: "workflow_dispatch", prNumber: "x" }, "no-pr"],
  ["a workflow run without a run", { eventName: "workflow_run" }, "fork"],
  ["another event", { eventName: "push" }, "no-pr"],
  ["a head in a fork", withHead({ repo: { full_name: "other/repo" } }), "fork"],
  ["a head without a repository", withHead({ repo: null }), "fork"],
  ["a branch name with a space", withHead({ ref: "a b" }), "no-pr"],
  ["a short head SHA", withHead({ sha: "2" }), "no-pr"],
  ["a missing base SHA", { event: { pull_request: pull({ base: { ref: "main" } }) } }, "no-pr"],
  [
    "a base that is not the default branch",
    { event: { pull_request: pull({ base: { ref: "other", sha: BASE } }) } },
    "untrusted-base",
  ],
  ["a denied sender", { event: { sender: DENIED } }, "bot-actor"],
  ["an unlisted sender", { event: { sender: STRANGER } }, "untrusted-actor"],
  ["an unlisted person who re-ran it", { runner: STRANGER }, "untrusted-rerunner"],
  ["an unlisted author", { event: { pull_request: pull({ user: STRANGER }) } }, "untrusted-author"],
];
for (const [name, options, reason] of refusals) {
  test(`the pull request check refuses ${name}`, async () => {
    await assert.rejects(evaluate(options), (error) => {
      assert.equal(error.reason, reason);
      return true;
    });
  });
}

test("every run of a workflow run must have a listed actor", async () => {
  const run = (over) => ({
    id: 7,
    head_sha: HEAD,
    head_repository: { full_name: REPO },
    actor: HUMAN,
    triggering_actor: HUMAN,
    ...over,
  });
  const github = async (_method, apiPath) =>
    apiPath.includes("/commits/")
      ? [pull({ state: "open" })]
      : { id: 5, run_attempt: 1, triggering_actor: HUMAN };
  const evaluateRun = (over) =>
    evaluate({ eventName: "workflow_run", event: { workflow_run: run(over) }, github });
  assert.equal((await evaluateRun()).proceed, "true");
  await assert.rejects(evaluateRun({ actor: STRANGER }), { reason: "untrusted-actor" });
  await assert.rejects(evaluateRun({ triggering_actor: DENIED }), { reason: "bot-actor" });
});

const FIELD = { name: "Work status", option: "agent-ready" };
const yamlCases = [
  [
    "options before the field id, comments and another section",
    'other:\n  field-id: 9\n"Work status": # field\n  options:\n    # none\n    "11": agent-ready # yes\n    12: other\n  field-id: "44"\nlast:\n  field-id: 7\n',
    { id: "44", option: "11" },
  ],
  [
    "a key after the options",
    "issue-status:\n  options:\n    11: 'agent-ready'\n  note: 1\n  12: agent-ready\n  field-id: 44\n",
    { id: "44", option: "11" },
  ],
  [
    "a second options block",
    "issue-status:\n  field-id: 44\n  options:\n    11: other\n  options:\n    12: agent-ready\n",
    { id: "44", option: "12" },
  ],
];
const yamlRefusals = [
  ["a missing section", "models:\n  field-id: 44\n"],
  ["a missing field id", "issue-status:\n  options:\n    11: agent-ready\n"],
  ["a missing option", "issue-status:\n  field-id: 44\n  options:\n    11: other\n"],
  ["an empty section", "issue-status:\nfield-id: 44\n"],
];

async function readYaml(text) {
  const { resolveAppFieldFromConfig } = await import(moduleUrl("app-field.mjs"));
  const file = path.join(makeTemporaryDirectory("ctt-yaml-"), "fields.yaml");
  fs.writeFileSync(file, text);
  return resolveAppFieldFromConfig(file, FIELD);
}

for (const [name, text, expected] of yamlCases) {
  test(`the YAML field config is read with ${name}`, async () => {
    assert.deepEqual(await readYaml(text), expected);
  });
}

for (const [name, text] of yamlRefusals) {
  test(`the YAML field config is refused with ${name}`, async () => {
    await assert.rejects(readYaml(text), { reason: "list-unreadable" });
  });
}

async function runMain(over, github = async () => ({})) {
  const { main } = await import(moduleUrl("check-trusted-trigger.mjs"));
  const dir = makeTemporaryDirectory("ctt-main-");
  const file = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const output = file("output", "");
  await main({
    github,
    env: {
      EVENT_NAME: "issues",
      EVENT_PATH: file("event.json", JSON.stringify({ action: "opened", sender: HUMAN })),
      REPOSITORY: REPO,
      TRUSTED_ACTORS_PATH: makeListFile(dir, { human: { ...HUMAN, kind: "human", login: "o" } }),
      REQUIRE_PR: "false",
      GITHUB_RUN_ID: "5",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_OUTPUT: output,
      ...over,
    },
  });
  return parseOutputs(fs.readFileSync(output, "utf8"));
}

test("main stops when its options, event or lists cannot be read", async () => {
  assert.equal((await runMain({ OPTIONS_JSON: "[" })).reason, "list-unreadable");
  assert.equal((await runMain({ EVENT_PATH: "/absent" })).reason, "no-pr");
  assert.equal((await runMain({ DENIED_ACTOR_IDS: "x" })).reason, "list-unreadable");
  assert.equal((await runMain({ BOT_SENDER_IDS: "x" })).reason, "list-unreadable");
});

test("main passes the switch and the trace on, also when it stops", async () => {
  const names = ["switch-name", "switch-expected-value", "traceparent"];
  const pick = (outputs) => names.map((name) => outputs[name]);
  const env = { EVENT_PATH: "/absent", VERIFY_TRIGGER_TRACEPARENT: " t " };
  assert.deepEqual(pick(await runMain(env)), [undefined, undefined, "t"]);
  assert.deepEqual(pick(await runMain({ ...env, VERIFY_TRIGGER_SWITCH_NAME: " s " })), [
    "s",
    "",
    "t",
  ]);
});

test("main names a failed read only when it is asked to", async () => {
  const { GitHubError } = await import(moduleUrl("github-client.mjs"));
  const github = async () => {
    throw new GitHubError(502, "GET");
  };
  assert.equal((await runMain({}, github)).reason, "untrusted-rerunner");
  assert.equal((await runMain({ FAULT_REASON: "true" }, github)).reason, "read-fault");
});

test("an issue event with issue-author needs the author to open the issue", async () => {
  const github = async () => ({ id: 5, run_attempt: 1, triggering_actor: HUMAN });
  const dir = makeTemporaryDirectory("ctt-author-");
  const reasonOf = async (event) => {
    const file = path.join(dir, "event.json");
    fs.writeFileSync(file, JSON.stringify({ action: "opened", sender: HUMAN, ...event }));
    return (await runMain({ EVENT_PATH: file, ISSUE_AUTHOR: "true" }, github)).reason;
  };
  assert.equal(await reasonOf({ issue: { user: HUMAN } }), "ok");
  assert.equal(await reasonOf({ issue: { user: STRANGER } }), "untrusted-actor");
  assert.equal(await reasonOf({ issue: { user: HUMAN }, action: "edited" }), "untrusted-actor");
  assert.equal(await reasonOf({ issue: {}, sender: {} }), "untrusted-actor");
});
