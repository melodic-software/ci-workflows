"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { fileClean, run, summaryTable } = require("./lane.cjs");
const {
  AUTH,
  CREDIT_STOP,
  KEY,
  KEY_NAME,
  PERMISSION_TEXT,
  REQUEST_ID,
  SESSION_LIMIT,
  SUCCESS,
  TOKEN,
  TOKEN_NAME,
  authLeg,
  captureStdout,
  legFile,
  result,
  root,
  runEnv,
} = require("./lane-test-helpers.cjs");

function readOutputs(file) {
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split(/=(.*)/su).slice(0, 2)),
  );
}

test("run writes the outputs, the log and the summary, and fails on a lane class", async () => {
  const dir = path.join(root, "run");
  const env = runEnv(dir, { LANE_API_KEY: "", LANE_SUBSCRIPTION_TOKEN: TOKEN });
  env.FAKE_SUB = legFile(dir, "sub.jsonl", SESSION_LIMIT);
  env.FAKE_SUB_EXIT = "1";
  await assert.rejects(
    () => run(env),
    /intake ended class=rate-limit on AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN/u,
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.equal(outputs["lane-class"], "rate-limit");
  assert.equal(outputs.credential, TOKEN_NAME);
  const log = fs
    .readFileSync(outputs["log-file"], "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    log.map((r) => [r.class, r.secret]),
    [["rate-limit", TOKEN_NAME]],
  );
  assert.equal(log[0].message, "You've hit your session limit · resets 3:45pm");
  const summaryText = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(
    summaryText,
    /\| 1 \| AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN \| rate-limit \| .* \| limit stop: rerun after the reset \|/u,
  );
  assert.equal(summaryText.includes("session limit"), false);
});

test("fileClean is true only for a readable file with no credential", async () => {
  const dir = path.join(root, "file-clean");
  fs.mkdirSync(dir);
  const write = (name, text) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    return file;
  };
  assert.equal(
    fileClean(write("clean.json", '[{"type":"result"}]'), [TOKEN]),
    true,
    "clean",
  );
  assert.equal(
    fileClean(write("key.json", '[{"text":"sk-ant-api03-abcdefghij"}]'), [
      TOKEN,
    ]),
    false,
    "key-shaped string",
  );
  assert.equal(
    fileClean(write("secret.json", `[{"text":"${TOKEN}"}]`), [TOKEN]),
    false,
    "leg secret",
  );
  assert.equal(
    fileClean(path.join(dir, "missing.json"), [TOKEN]),
    false,
    "missing file",
  );
});

test("run writes execution-file-clean from a scan of the execution file", async () => {
  for (const [name, messages, expected] of [
    ["clean", SESSION_LIMIT, "true"],
    [
      "secret",
      [
        {
          type: "user",
          message: {
            content: [{ type: "tool_result", content: `env: ${TOKEN}` }],
          },
        },
        ...SESSION_LIMIT,
      ],
      "false",
    ],
  ]) {
    const dir = path.join(root, `run-execution-file-${name}`);
    const env = runEnv(dir, {
      LANE_API_KEY: "",
      LANE_SUBSCRIPTION_TOKEN: TOKEN,
    });
    env.FAKE_SUB = legFile(dir, "sub.jsonl", messages);
    env.FAKE_SUB_EXIT = "1";
    await assert.rejects(() => run(env), /class=rate-limit/u, name);
    const outputs = readOutputs(env.GITHUB_OUTPUT);
    assert.equal(outputs["execution-file-clean"], expected, name);
    assert.ok(
      fs.existsSync(outputs["execution-file"]),
      `${name}: the file is kept`,
    );
  }
});

test("run on a key-leg credit stop sets lane-class credit-stop and starts no subscription leg", async () => {
  const dir = path.join(root, "run-credit-stop");
  const env = runEnv(dir, {});
  env.FAKE_KEY = legFile(dir, "key.jsonl", CREDIT_STOP);
  env.FAKE_KEY_EXIT = "1";
  env.FAKE_SUB = legFile(dir, "sub.jsonl", SUCCESS);
  env.FAKE_SUB_EXIT = "0";
  await assert.rejects(
    () => run(env),
    /intake ended class=credit-stop on AUTOMATIONS_CLAUDE_API_KEY/u,
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.equal(outputs["lane-class"], "credit-stop");
  const calls = fs.readFileSync(env.FAKE_CALLS, "utf8").trim().split("\n");
  assert.deepEqual(
    calls.map((l) => JSON.parse(l).leg),
    ["KEY"],
  );
  const summaryText = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(
    summaryText,
    /\| 1 \| AUTOMATIONS_CLAUDE_API_KEY \| credit-stop \| .* \| subscription \| credits used up: the subscription job runs; the owner rotates a key by hand when needed \|/u,
  );
  assert.equal(summaryText.includes("Credit balance"), false);
  assert.equal(readOutputs(env.GITHUB_OUTPUT).handoff, "true");
});

test("run on a rejected key sets handoff and a summary row that names the dead key", async () => {
  const dir = path.join(root, "run-auth");
  const env = runEnv(dir, {});
  env.FAKE_KEY = legFile(dir, "key.jsonl", AUTH);
  env.FAKE_KEY_EXIT = "1";
  await assert.rejects(
    () => run(env),
    /intake ended class=auth on AUTOMATIONS_CLAUDE_API_KEY/u,
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "true");
  const summaryText = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(
    summaryText,
    /\| 1 \| AUTOMATIONS_CLAUDE_API_KEY \| auth \| .* \| subscription \| credential unusable: 401 or 402 hands off to the subscription job, 403 \(permission\) stops the run; the owner fixes the key by hand \|/u,
  );
  const [record] = fs
    .readFileSync(outputs["log-file"], "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual([record.class, record.next], ["auth", "subscription"]);
});

test("run on a 403 key stops with no handoff and names the error in the log, summary and record", async () => {
  const dir = path.join(root, "run-permission");
  const env = runEnv(dir, {});
  env.FAKE_KEY = legFile(
    dir,
    "key.jsonl",
    authLeg({ status: 403, text: PERMISSION_TEXT }),
  );
  env.FAKE_KEY_EXIT = "1";
  const facts = `api_error_status=403 error_type=permission_error error_code=workspace_access_denied request_id=${REQUEST_ID}`;
  await assert.rejects(
    () => run(env),
    (error) =>
      error.message ===
      `intake ended class=auth on AUTOMATIONS_CLAUDE_API_KEY ${facts}`,
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "false");
  const summaryText = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.equal(summaryText.includes(`| auth | ${facts} |`), true);
  assert.equal(summaryText.includes("not permitted"), false);
  const [record] = fs
    .readFileSync(outputs["log-file"], "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    [record.class, record.next, record.request_id],
    ["auth", null, REQUEST_ID],
  );
});

function structuredRun(name, messages, exit, overrides = {}) {
  const dir = path.join(root, name);
  const schema = path.join(root, `${name}-schema.json`);
  fs.writeFileSync(schema, '{"type":"object"}');
  const env = runEnv(dir, { LANE_JSON_SCHEMA_FILE: schema, ...overrides });
  env.FAKE_KEY = legFile(dir, "key.jsonl", messages);
  env.FAKE_KEY_EXIT = String(exit);
  return env;
}

const FINDINGS = { findings: 2, summary: "Two findings.", comments: [] };

test("a successful leg with json-schema-file writes the structured output to its own file", async () => {
  const env = structuredRun(
    "run-structured",
    [
      { type: "system", subtype: "init" },
      result({ structured_output: FINDINGS }),
    ],
    0,
  );
  await run(env);
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(outputs["structured-output-file"], "utf8")),
    FINDINGS,
  );
  assert.notEqual(outputs["log-file"], "");
});

test("no structured-output-file without json-schema-file, on a failed leg, or with no object", async () => {
  const maxTurns = result({
    subtype: "error_max_turns",
    is_error: true,
    structured_output: FINDINGS,
  });
  for (const [name, messages, exit, overrides] of [
    [
      "run-structured-no-schema",
      [result({ structured_output: FINDINGS })],
      0,
      { LANE_JSON_SCHEMA_FILE: "" },
    ],
    ["run-structured-max-turns", [maxTurns], 1, {}],
    [
      "run-structured-string",
      [result({ structured_output: "not an object" })],
      0,
      {},
    ],
  ]) {
    const env = structuredRun(name, messages, exit, overrides);
    try {
      await run(env);
    } catch (error) {
      assert.equal(name, "run-structured-max-turns", error.message);
    }
    const outputs = readOutputs(env.GITHUB_OUTPUT);
    assert.equal(outputs["structured-output-file"], "", name);
    assert.equal(
      fs.existsSync(path.join(env.LANE_WORK_DIR, "structured-output.json")),
      false,
      name,
    );
  }
});

test("a structured output holding the credential or a key shape is not written and fails the step", async () => {
  for (const planted of [KEY, "sk-ant-api03-abcdefghijkl"]) {
    const env = structuredRun(
      `run-structured-leak-${planted.length}`,
      [
        result({
          structured_output: { ...FINDINGS, summary: `see ${planted}` },
        }),
      ],
      0,
    );
    await assert.rejects(
      () => run(env),
      /the structured output held a credential and was not written/u,
    );
    const outputs = readOutputs(env.GITHUB_OUTPUT);
    assert.equal(outputs["lane-class"], "credential-stop");
    assert.equal(outputs["structured-output-file"], "");
    assert.equal(
      fs.existsSync(path.join(env.LANE_WORK_DIR, "structured-output.json")),
      false,
    );
    assert.notEqual(outputs["log-file"], "");
  }
});

test("a clean leg whose log the scan withholds ends credential-stop", async () => {
  const dir = path.join(root, "run-clean-log-leak");
  const env = runEnv(dir);
  env.FAKE_KEY = legFile(dir, "key.jsonl", [
    { type: "system", subtype: "init" },
    result({
      modelUsage: {
        "sk-ant-api03-abcdefghijkl": { inputTokens: 1, outputTokens: 1 },
      },
    }),
  ]);
  env.FAKE_KEY_EXIT = "0";
  await assert.rejects(
    () => run(env),
    /the execution log held a credential and was not written/u,
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.equal(outputs["lane-class"], "credential-stop");
  assert.equal(outputs["log-file"], "");
});

test("a failed leg whose log the scan withholds keeps its own class", async () => {
  const dir = path.join(root, "run-log-leak");
  const env = runEnv(dir);
  const leak = CREDIT_STOP.map((m) =>
    m.type === "result"
      ? { ...m, result: "Credit balance is too low sk-ant-api03-abcdefghijkl" }
      : m,
  );
  env.FAKE_KEY = legFile(dir, "key.jsonl", leak);
  env.FAKE_KEY_EXIT = "1";
  await assert.rejects(
    () => run(env),
    /the execution log held a credential and was not written/u,
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.equal(outputs["lane-class"], "credit-stop");
  assert.equal(outputs["log-file"], "");
});

test("run refuses both credentials before any leg starts", async () => {
  const dir = path.join(root, "run-two-credentials");
  const env = runEnv(dir, { LANE_SUBSCRIPTION_TOKEN: TOKEN });
  env.FAKE_KEY = legFile(dir, "key.jsonl", SUCCESS);
  env.FAKE_SUB = legFile(dir, "sub.jsonl", SUCCESS);
  await assert.rejects(() => run(env), /2 credentials/u);
  assert.equal(fs.existsSync(env.FAKE_CALLS), false);
  assert.equal(fs.existsSync(env.GITHUB_OUTPUT), false);
});

test("the summary shows a closed token per class and never a record's message", async () => {
  const record = (failureClass) => ({
    leg: 1,
    secret: KEY_NAME,
    class: failureClass,
    num_turns: 0,
    denials: { count: 0 },
    resets: null,
    next: null,
    message: "::error::planted CLI text",
  });
  const classes = [
    "",
    "credit-stop",
    "auth",
    "rate-limit",
    "timeout",
    "max-turns",
    "overloaded",
    "other",
    "unknown",
    "constructor",
  ];
  const table = summaryTable(classes.map(record));
  assert.equal(table.includes("planted"), false);
  assert.match(table, /\| success \| {2}\| 0 \| 0 \| {2}\| {2}\| {2}\|$/mu);
  assert.match(
    table,
    /\| auth \| .* \| credential unusable: 401 or 402 hands off to the subscription job, 403 \(permission\) stops the run; the owner fixes the key by hand \|/u,
  );
  assert.match(table, /\| unknown \| .* \| see the step log \|/u);
  assert.match(table, /\| constructor \| .* \| see the step log \|/u);
  assert.doesNotMatch(table, /spend limit/iu);
});

test("a handoff to the fallback job says the fallback job runs instead, whatever the class", async () => {
  const record = (failureClass, next) => ({
    leg: 1,
    secret: TOKEN_NAME,
    class: failureClass,
    num_turns: 0,
    denials: { count: 0 },
    resets: null,
    next,
  });
  for (const [failureClass, reason, note] of [
    [
      "auth",
      "auth",
      "credential refused: the fallback job runs instead; the owner replaces the secret",
    ],
    ["other", "credit-stop", "credits used up: the fallback job runs instead"],
    ["rate-limit", "limit-stop", "limit stop: the fallback job runs instead"],
  ]) {
    const table = summaryTable([record(failureClass, "fallback")], reason);
    assert.match(
      table,
      new RegExp(`\\| fallback \\| ${note} \\|$`, "mu"),
      reason,
    );
  }
  assert.match(
    summaryTable([record("rate-limit", null)], ""),
    /\| rate-limit \| .* \| limit stop: rerun after the reset \|$/mu,
  );
  assert.match(
    summaryTable([record("auth", "subscription")], "auth"),
    /\| subscription \| credential unusable: 401 or 402 hands off to the subscription job/u,
  );
});

test("a handoff with no further leg says so and names no fallback job", async () => {
  const record = (failureClass) => ({
    leg: 1,
    secret: TOKEN_NAME,
    class: failureClass,
    num_turns: 0,
    denials: { count: 0 },
    resets: null,
    next: null,
  });
  for (const [failureClass, reason, note] of [
    [
      "auth",
      "auth",
      "credential refused: handed off, no further leg runs; the owner replaces the secret",
    ],
    [
      "other",
      "credit-stop",
      "credits used up: handed off, no further leg runs",
    ],
    ["rate-limit", "limit-stop", "limit stop: handed off, no further leg runs"],
  ]) {
    const table = summaryTable([record(failureClass)], reason);
    assert.match(table, new RegExp(`\\|  \\| ${note} \\|$`, "mu"), reason);
    assert.doesNotMatch(table, /fallback/u, reason);
  }
});

test("run on a refused last subscription leg with handoff-only warns once and names no fallback job", async () => {
  const dir = path.join(root, "run-handoff-only-auth");
  const env = runEnv(dir, {
    LANE_API_KEY: "",
    LANE_SUBSCRIPTION_TOKEN: TOKEN,
    LANE_FALLBACK_READY: "handoff-only",
  });
  env.FAKE_SUB = legFile(dir, "sub.jsonl", AUTH);
  env.FAKE_SUB_EXIT = "1";
  const lines = await captureStdout(() => run(env));
  assert.deepEqual(
    lines.filter((l) => l.includes("run-claude-cli credential")),
    [
      "::warning title=run-claude-cli credential::class=auth: the API refused AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN; the owner must replace the secret. No further leg runs.",
    ],
  );
  const outputs = readOutputs(env.GITHUB_OUTPUT);
  assert.deepEqual(
    [outputs.handoff, outputs["handoff-reason"]],
    ["true", "auth"],
  );
  const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(
    summary,
    /\| {2}\| credential refused: handed off, no further leg runs; the owner replaces the secret \|/u,
  );
  assert.doesNotMatch(summary, /fallback/u);
});

test("run on a refused subscription token with a fallback ready warns the owner once, after the stop-commands block", async () => {
  const dir = path.join(root, "run-fallback-auth");
  const env = runEnv(dir, {
    LANE_API_KEY: "",
    LANE_SUBSCRIPTION_TOKEN: TOKEN,
    LANE_FALLBACK_READY: "true",
  });
  env.FAKE_SUB = legFile(dir, "sub.jsonl", AUTH);
  env.FAKE_SUB_EXIT = "1";
  const lines = await captureStdout(() => run(env));
  const opened = lines.findIndex((l) => l.startsWith("::stop-commands::"));
  const closed = lines.indexOf(
    `::${lines[opened].slice("::stop-commands::".length)}::`,
  );
  const warnings = lines
    .map((l, i) => [l, i])
    .filter(([l]) => l.startsWith("::warning") && l.includes("class=auth"));
  assert.deepEqual(
    warnings.map(([l]) => l),
    [
      "::warning title=run-claude-cli credential::class=auth: the API refused AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN; the owner must replace the secret. The fallback job runs instead.",
    ],
  );
  assert.ok(warnings[0][1] > closed);
  assert.equal(readOutputs(env.GITHUB_OUTPUT)["handoff-reason"], "auth");
  assert.match(
    fs.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"),
    /\| fallback \| credential refused: the fallback job runs instead; the owner replaces the secret \|/u,
  );
});

test("no refused-credential warning without an auth handoff to the fallback job", async () => {
  for (const [name, overrides, leg, messages] of [
    ["key auth", {}, "KEY", AUTH],
    [
      "no fallback",
      { LANE_API_KEY: "", LANE_SUBSCRIPTION_TOKEN: TOKEN },
      "SUB",
      AUTH,
    ],
    [
      "limit stop",
      {
        LANE_API_KEY: "",
        LANE_SUBSCRIPTION_TOKEN: TOKEN,
        LANE_FALLBACK_READY: "true",
      },
      "SUB",
      SESSION_LIMIT,
    ],
  ]) {
    const dir = path.join(
      root,
      `run-no-auth-warning-${name.replace(" ", "-")}`,
    );
    const env = runEnv(dir, overrides);
    env[`FAKE_${leg}`] = legFile(dir, "leg.jsonl", messages);
    env[`FAKE_${leg}_EXIT`] = "1";
    const lines = await captureStdout(() => run(env));
    assert.equal(
      lines.some((l) => l.includes("run-claude-cli credential")),
      false,
      name,
    );
  }
});
