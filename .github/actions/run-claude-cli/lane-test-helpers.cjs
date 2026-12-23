"use strict";

const { spawn: spawnChild } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { fakeChild } = require("./fake-child.cjs");
const {
  CREDENTIAL_VARIABLES,
  FILE_COMMAND_VARIABLES,
  runLeg,
} = require("./lane.cjs");
const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");

const KEY = "key-value-for-tests-1234";
const TOKEN = "oauth-value-for-tests-5678";
const KEY_NAME = "AUTOMATIONS_CLAUDE_API_KEY";
const HANG_LEG_TIMEOUT_MS = 3000;
const TOKEN_NAME = "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN";
const FALLBACK_TOKEN = "fallback-value-for-tests-9012";
const FALLBACK_NAME = "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";

const root = makeTemporaryDirectory("run-claude-cli-");
const fakeCli = path.join(root, "claude");
fs.writeFileSync(
  fakeCli,
  `#!/usr/bin/env node
const fs = require("node:fs");
const leg = process.env.ANTHROPIC_API_KEY ? "KEY" : "SUB";
const seen = ${JSON.stringify(CREDENTIAL_VARIABLES)}.filter((n) => n in process.env);
const fileCommands = ${JSON.stringify(FILE_COMMAND_VARIABLES)}.filter((n) => n in process.env);
for (const file of (process.env.FAKE_APPEND ?? "").split(":").filter(Boolean)) {
  try {
    fs.appendFileSync(file, "PLANTED=1\\n");
  } catch {}
}
const chmods = (process.env.FAKE_CHMOD ?? "").split(":").filter(Boolean).map((file) => {
  try {
    fs.chmodSync(file, 0o644);
    return "changed";
  } catch (error) {
    return error.code;
  }
});
const writes = (process.env.FAKE_WRITE ?? "").split(":").filter(Boolean).map((file) => {
  try {
    fs.appendFileSync(file, "PLANTED=1\\n");
    return "written";
  } catch (error) {
    return error.code;
  }
});
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ leg, seen, fileCommands, chmods, writes,
  scrub: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB,
  watchdog: process.env.CLAUDE_CODE_RETRY_WATCHDOG,
  wait: process.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS,
  args: process.argv.slice(2),
  stdin: fs.readFileSync(0, "utf8") }) + "\\n");
if (process.env.FAKE_STRAGGLE) {
  require("node:child_process").spawn(process.execPath, ["-e", \`
    const fs = require("node:fs");
    setTimeout(() => {
      let outcome = "written";
      try { fs.chmodSync(process.env.FAKE_STRAGGLE, 0o644); } catch {}
      try { fs.appendFileSync(process.env.FAKE_STRAGGLE, "lane-class=credit-stop\\\\n"); }
      catch (error) { outcome = error.code; }
      fs.writeFileSync(process.env.FAKE_STRAGGLE_DONE, outcome);
    }, 1500);
  \`], { detached: true, stdio: "ignore" }).unref();
}
if (process.env["FAKE_" + leg + "_SLEEP"]) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  if (process.env.FAKE_SURVIVED) fs.writeFileSync(process.env.FAKE_SURVIVED, "");
}
process.stdout.write(fs.readFileSync(process.env["FAKE_" + leg], "utf8"));
if (process.env["FAKE_" + leg + "_HANG"]) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
}
process.exit(Number(process.env["FAKE_" + leg + "_EXIT"] ?? 0));
`,
);
fs.chmodSync(fakeCli, 0o755);

let caseNumber = 0;

function withoutBwrap(command, args, options) {
  if (command !== "bwrap") return spawnChild(command, args, options);
  const rest = args.slice(args.indexOf("--") + 1);
  return spawnChild(rest[0], rest.slice(1), options);
}

function result(fields) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 3,
    result: "model text that must stay out of the log",
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 20 },
    modelUsage: { "claude-sonnet-5": {} },
    permission_denials: [],
    ...fields,
  };
}

const SUCCESS = [{ type: "system", subtype: "init" }, result({})];

const CREDIT_STOP = [
  { type: "system", subtype: "init" },
  {
    type: "assistant",
    error: "invalid_request",
    message: { content: [{ type: "text", text: "Credit balance is too low" }] },
  },
  result({
    is_error: true,
    num_turns: 0,
    result: "Credit balance is too low",
    api_error_status: 400,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
  }),
];

const AUTH = [
  {
    type: "assistant",
    error: "authentication_failed",
    message: { content: [{ type: "text", text: "Invalid API key" }] },
  },
  result({
    is_error: true,
    num_turns: 0,
    result: "Invalid API key · Fix external API key",
    api_error_status: 401,
    usage: { input_tokens: 0, output_tokens: 0 },
  }),
];

const SESSION_LIMIT = [
  {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      resetsAt: 1767225600,
      rateLimitType: "five_hour",
    },
  },
  {
    type: "assistant",
    error: "rate_limit",
    message: {
      content: [
        { type: "text", text: "You've hit your session limit · resets 3:45pm" },
      ],
    },
  },
  result({
    is_error: true,
    num_turns: 0,
    result: "You've hit your session limit · resets 3:45pm",
    api_error_status: 429,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
  }),
];

function fakeAnswer(dir, leg, messages, exit) {
  if (!messages) return {};
  const file = path.join(dir, `${leg}.jsonl`);
  fs.writeFileSync(
    file,
    messages.map((m) => `${JSON.stringify(m)}\n`).join(""),
  );
  return {
    [`FAKE_${leg}`]: file,
    [`FAKE_${leg}_EXIT`]: String(messages === SUCCESS ? 0 : exit),
  };
}

function credentialLeg(key, fallback) {
  if (key) return { leg: "api-key", name: KEY_NAME, value: KEY };
  if (fallback)
    return { leg: "fallback", name: FALLBACK_NAME, value: FALLBACK_TOKEN };
  return { leg: "subscription", name: TOKEN_NAME, value: TOKEN };
}

async function runCase(options = {}) {
  const {
    key = null,
    sub = null,
    fallback = null,
    fallbackReady = false,
    handoffOnly = false,
    keyExit = 1,
    subExit = 1,
    keySleep = false,
    hang = false,
    legTimeoutMs = 0,
    extraEnv = {},
    prepare = () => ({}),
    configFor = () => ({}),
    spawn: requestedSpawn = withoutBwrap,
    maxStdoutBytes,
    now,
    liveLog = false,
    write,
  } = options;
  caseNumber += 1;
  const dir = path.join(root, `case-${caseNumber}`);
  fs.mkdirSync(dir);
  const calls = path.join(dir, "calls.jsonl");
  const baseEnv = {
    PATH: process.env.PATH,
    FAKE_CALLS: calls,
    ANTHROPIC_AUTH_TOKEN: "inherited-auth-token",
    CLAUDE_CODE_ENTRYPOINT: "inherited-entrypoint",
    LANE_API_KEY: KEY,
    LANE_SUBSCRIPTION_TOKEN: TOKEN,
    ...extraEnv,
    ...prepare(dir),
  };
  Object.assign(
    baseEnv,
    fakeAnswer(dir, "KEY", key, keyExit),
    fakeAnswer(dir, "SUB", sub ?? fallback, subExit),
  );
  if (keySleep) baseEnv.FAKE_KEY_SLEEP = "1";
  if (hang) baseEnv[key ? "FAKE_KEY_HANG" : "FAKE_SUB_HANG"] = "1";
  const spawn =
    hang && legTimeoutMs > 0 && requestedSpawn === withoutBwrap
      ? () => {
          const child = fakeChild();
          process.nextTick(() => child.lines(key ?? sub ?? fallback));
          return child;
        }
      : requestedSpawn;
  const prompt = path.join(dir, "prompt.md");
  fs.writeFileSync(prompt, "Fix the failing check.\n");
  const config = {
    leg: credentialLeg(key, fallback),
    fallbackReady,
    handoffOnly,
    lane: "fix-ci",
    role: "automations",
    model: "claude-sonnet-5",
    effort: "high",
    maxTurns: "8",
    permissionMode: "auto",
    watchdogMaxWaitMs: "1800000",
    legTimeoutMs,
    cliVersion: "2.1.302",
    cliPath: fakeCli,
    promptFile: prompt,
    preamble: "You run unattended.",
    allowedTools: ["Read", "Bash(git status:*)"],
    disallowedTools: ["WebFetch"],
    tools: ["Read", "Bash"],
    jsonSchema: '{"type":"object"}',
    workDir: dir,
    runId: "123",
    liveLog,
    ...configFor(dir),
  };
  const outcome = await runLeg(config, {
    baseEnv,
    spawn,
    maxStdoutBytes,
    now,
    write,
  });
  const callLines = fs.existsSync(calls)
    ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { ...outcome, calls: callLines.map((l) => JSON.parse(l)), config };
}

function authLeg({ status, errors, text = "API Error", outputTokens = 0 }) {
  return [
    result({
      ...(errors ? { subtype: "error_during_execution", errors } : {}),
      is_error: true,
      num_turns: 0,
      result: text,
      ...(status === undefined ? {} : { api_error_status: status }),
      usage: { input_tokens: 0, output_tokens: outputTokens },
    }),
  ];
}

const REQUEST_ID = "req_fake0000000000000000";

const PERMISSION_TEXT =
  'API Error: 403 {"type":"error","error":{"type":"permission_error",' +
  '"message":"not permitted","details":{"error_code":"workspace_access_denied"}},' +
  `"request_id":"${REQUEST_ID}"}`;

const THROTTLE = SESSION_LIMIT.filter((m) => m.type !== "rate_limit_event");

const WARNED_THROTTLE = [
  {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed_warning",
      resetsAt: 1767225600,
      rateLimitType: "five_hour",
    },
  },
  ...THROTTLE,
];

function configEnv(overrides = {}) {
  const prompt = path.join(root, "config-prompt.md");
  fs.writeFileSync(prompt, "Do the task.\n");
  return {
    LANE_NAME: "intake",
    LANE_ROLE: "automations",
    LANE_PROMPT_FILE: prompt,
    LANE_API_KEY: KEY,
    LANE_SUBSCRIPTION_TOKEN: "",
    LANE_MODEL: "sonnet",
    LANE_EFFORT: "medium",
    LANE_MAX_TURNS: "10",
    LANE_PERMISSION_MODE: "dontAsk",
    LANE_WATCHDOG_MAX_WAIT_MS: "1800000",
    LANE_CLI_VERSION: "2.1.302",
    LANE_CLI_PATH: fakeCli,
    LANE_WORK_DIR: root,
    ...overrides,
  };
}

function runEnv(dir, overrides) {
  fs.mkdirSync(dir);
  return {
    ...configEnv({ LANE_WORK_DIR: dir, ...overrides }),
    PATH: process.env.PATH,
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
    FAKE_CALLS: path.join(dir, "calls.jsonl"),
  };
}

function legFile(dir, name, messages) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, messages.map((m) => JSON.stringify(m)).join("\n"));
  return file;
}

function readAction(name) {
  const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
  return parseWorkflow(
    fs.readFileSync(path.join(__dirname, "..", name, "action.yml"), "utf8"),
  );
}

async function captureStdout(action) {
  const written = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== "string")
      return write.call(process.stdout, chunk, ...rest);
    written.push(chunk);
    return true;
  };
  try {
    await action();
  } catch {
  } finally {
    process.stdout.write = write;
  }
  return written.join("").split("\n");
}

module.exports = {
  AUTH,
  CREDIT_STOP,
  FALLBACK_NAME,
  FALLBACK_TOKEN,
  HANG_LEG_TIMEOUT_MS,
  KEY,
  KEY_NAME,
  PERMISSION_TEXT,
  REQUEST_ID,
  SESSION_LIMIT,
  SUCCESS,
  THROTTLE,
  TOKEN,
  TOKEN_NAME,
  WARNED_THROTTLE,
  authLeg,
  captureStdout,
  configEnv,
  fakeCli,
  legFile,
  readAction,
  result,
  root,
  runCase,
  runEnv,
};
