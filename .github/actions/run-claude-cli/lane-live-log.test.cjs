"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { fakeChild } = require("./fake-child.cjs");
const {
  LaneError,
  LIVE_VALUE_CHARS,
  LIVE_WITHHELD,
  holdsCredential,
  readConfig,
  run,
} = require("./lane.cjs");
const {
  AUTH,
  CREDIT_STOP,
  SESSION_LIMIT,
  SUCCESS,
  TOKEN,
  TOKEN_NAME,
  captureStdout,
  configEnv,
  legFile,
  readAction,
  result,
  root,
  runCase,
  runEnv,
} = require("./lane-test-helpers.cjs");

const { usageWarning } = require("./lane.cjs");

const limitEvent = (
  status,
  rateLimitType,
  utilization,
  resetsAt = 1767225600,
) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, resetsAt, rateLimitType, utilization },
});

const WARNED = [
  { type: "system", subtype: "init" },
  limitEvent("allowed", "five_hour", 0.61),
  limitEvent("allowed_warning", "five_hour", 0.8249),
  limitEvent("allowed", "seven_day", 0.3, 1767830400),
  result({
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 2_500_000,
      cache_creation_input_tokens: 400,
    },
  }),
];

test("the log records each window's max utilization, reset and last status, and the leg's tokens", async () => {
  const [record] = (await runCase({ sub: WARNED })).records;
  assert.deepEqual(record.rate_limits, {
    five_hour: {
      utilization: 0.82,
      resets_at: "2026-01-01T00:00:00Z",
      status: "allowed_warning",
    },
    seven_day: {
      utilization: 0.3,
      resets_at: "2026-01-08T00:00:00Z",
      status: "allowed",
    },
  });
  assert.deepEqual(record.usage, {
    input_tokens: 10,
    output_tokens: 20,
    cache_read_input_tokens: 2_500_000,
    cache_creation_input_tokens: 400,
  });
  assert.deepEqual(
    (await runCase({ key: SUCCESS })).records[0].rate_limits,
    {},
  );
});

test("usageWarning names the secret and every window at a warning or at 0.70 or more", async () => {
  const record = (rateLimits) => ({
    secret: TOKEN_NAME,
    rate_limits: rateLimits,
  });
  const at = "2026-01-01T00:00:00Z";
  assert.equal(
    usageWarning(
      record({
        five_hour: {
          utilization: 0.5,
          resets_at: at,
          status: "allowed_warning",
        },
        seven_day: {
          utilization: 0.7,
          resets_at: "2026-01-08T00:00:00Z",
          status: "allowed",
        },
        seven_day_opus: { utilization: 0.69, resets_at: at, status: "allowed" },
        overage: { utilization: null, resets_at: null, status: "rejected" },
      }),
    ),
    "::warning title=run-claude-cli usage::AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN is near a subscription usage limit: " +
      "window=five_hour utilization=0.5 status=allowed_warning resets=2026-01-01T00:00:00Z; " +
      "window=seven_day utilization=0.7 status=allowed resets=2026-01-08T00:00:00Z; " +
      "window=overage status=rejected",
  );
  assert.equal(
    usageWarning(
      record({
        five_hour: { utilization: 0.69, resets_at: at, status: "allowed" },
      }),
    ),
    null,
  );
  assert.equal(usageWarning(record({})), null);
});

test("run writes one usage warning after the stop-commands block ends, on a stop too", async () => {
  for (const [name, messages, exit] of [
    ["run-warned", WARNED, "0"],
    [
      "run-warned-stop",
      [limitEvent("allowed_warning", "five_hour", 0.9), ...SESSION_LIMIT],
      "1",
    ],
  ]) {
    const dir = path.join(root, name);
    const env = runEnv(dir, {
      LANE_API_KEY: "",
      LANE_SUBSCRIPTION_TOKEN: TOKEN,
    });
    env.FAKE_SUB = legFile(dir, "sub.jsonl", messages);
    env.FAKE_SUB_EXIT = exit;
    const lines = await captureStdout(() => run(env));
    const opened = lines.findIndex((l) => l.startsWith("::stop-commands::"));
    const token = lines[opened].slice("::stop-commands::".length);
    const closed = lines.indexOf(`::${token}::`);
    const warnings = lines
      .map((l, i) => [l, i])
      .filter(([l]) => l.startsWith("::warning title=run-claude-cli usage::"));
    assert.equal(warnings.length, 1, name);
    assert.ok(closed > opened && warnings[0][1] > closed, name);
    assert.match(
      warnings[0][0],
      /AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN .* window=five_hour /u,
      name,
    );
    assert.equal(holdsCredential(warnings[0][0], [TOKEN]), false);
  }
});

test("a rejected window below 0.70 still gets the warning line", async () => {
  assert.equal(
    usageWarning({
      secret: TOKEN_NAME,
      rate_limits: {
        seven_day: {
          utilization: 0.5,
          resets_at: "2026-01-08T00:00:00Z",
          status: "rejected",
        },
      },
    }),
    "::warning title=run-claude-cli usage::AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN is near a subscription usage limit: " +
      "window=seven_day utilization=0.5 status=rejected resets=2026-01-08T00:00:00Z",
  );
});

const TURNS = [
  { type: "system", subtype: "init", tools: ["SYSTEM-TEXT"] },
  {
    type: "assistant",
    message: {
      id: "m1",
      content: [
        { type: "thinking", thinking: "THINKING-TEXT" },
        { type: "text", text: "I will check the tree.\n\nThen fix it." },
      ],
    },
  },
  {
    type: "assistant",
    message: {
      id: "m1",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "git status", description: "Show status" },
        },
      ],
    },
  },
  {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "TOOL-RESULT-TEXT" },
        { type: "text", text: "USER-TEXT" },
      ],
    },
  },
  {
    type: "assistant",
    message: {
      id: "m2",
      content: [
        { type: "redacted_thinking", data: "REDACTED-DATA" },
        {
          type: "tool_use",
          id: "t2",
          name: "Read",
          input: { file_path: "/w/a.txt", limit: 20 },
        },
      ],
    },
  },
  {
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t2", content: "OTHER-RESULT" },
      ],
    },
  },
  {
    type: "assistant",
    message: { id: "m3", content: [{ type: "text", text: "Done." }] },
  },
  result({ result: "FINAL-RESULT-TEXT" }),
];

async function liveCase(messages, options = {}) {
  const printed = [];
  const outcome = await runCase({
    sub: messages,
    subExit: 0,
    liveLog: true,
    write: (text) => printed.push(text),
    ...options,
  });
  return { ...outcome, printed: printed.join("").split("\n").filter(Boolean) };
}

test("the live view prints the agent's text lines and tool calls with their turn, and nothing else", async () => {
  const { printed, outputs } = await liveCase(TURNS);
  assert.deepEqual(printed, [
    "[turn 1] I will check the tree.",
    "[turn 1] Then fix it.",
    "[turn 1] tool Bash command=git status description=Show status",
    "[turn 2] tool Read file_path=/w/a.txt limit=20",
    "[turn 3] Done.",
  ]);
  const all = printed.join("\n");
  for (const hidden of [
    "SYSTEM-TEXT",
    "THINKING-TEXT",
    "REDACTED-DATA",
    "TOOL-RESULT-TEXT",
    "USER-TEXT",
    "OTHER-RESULT",
    "FINAL-RESULT-TEXT",
  ]) {
    assert.equal(all.includes(hidden), false, hidden);
  }
  assert.equal(outputs["lane-class"], "");
});

test("the live view never prints an assistant message the CLI wrote as an error", async () => {
  for (const messages of [CREDIT_STOP, AUTH, SESSION_LIMIT]) {
    const { printed } = await liveCase(messages, { subExit: 1 });
    assert.deepEqual(printed, []);
  }
});

test("with live-log false the leg prints nothing", async () => {
  const printed = [];
  await runCase({
    sub: TURNS,
    subExit: 0,
    write: (text) => printed.push(text),
  });
  assert.deepEqual(printed, []);
});

test("each tool argument value is cut to the fixed length with newlines collapsed", async () => {
  const command = `echo one\r\necho two\n${"x".repeat(500)}`;
  const { printed } = await liveCase([
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            name: "Bash",
            input: { command, options: { nested: "a\nb" } },
          },
        ],
      },
    },
    result({}),
  ]);
  const flat = command.replace(/[\r\n]+/gu, " ");
  assert.equal(LIVE_VALUE_CHARS, 200);
  assert.deepEqual(printed, [
    `[turn 1] tool Bash command=${flat.slice(0, 200)}... options={"nested":"a\\nb"}`,
  ]);
});

test("a live line holding a credential prints as the placeholder, even when the cut hides it", async () => {
  const straddle = `${"y".repeat(LIVE_VALUE_CHARS - 5)}${TOKEN}`;
  assert.equal(
    holdsCredential(straddle.slice(0, LIVE_VALUE_CHARS), [TOKEN]),
    false,
  );
  const { printed } = await liveCase([
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: `safe line\nthe token is ${TOKEN}` },
          { type: "text", text: "a key sk-ant-api03-abcdefghij here" },
          { type: "tool_use", name: "Bash", input: { command: straddle } },
          { type: "tool_use", name: "Bash", input: { command: "ls" } },
        ],
      },
    },
    result({}),
  ]);
  assert.deepEqual(printed, [
    "[turn 1] safe line",
    `[turn 1] ${LIVE_WITHHELD}`,
    `[turn 1] ${LIVE_WITHHELD}`,
    `[turn 1] ${LIVE_WITHHELD}`,
    "[turn 1] tool Bash command=ls",
  ]);
  assert.equal(holdsCredential(printed.join("\n"), [TOKEN]), false);
  assert.equal(printed.join("\n").includes(TOKEN.slice(0, 5)), false);
});

test("malformed assistant events print what they can and the leg still ends normally", async () => {
  const { printed, outputs, records } = await liveCase([
    { type: "assistant" },
    { type: "assistant", message: null },
    { type: "assistant", message: { content: "not a list" } },
    {
      type: "assistant",
      message: {
        content: [
          null,
          {},
          { type: "text", text: 5 },
          { type: "tool_use", name: 7, input: null },
          { type: "tool_use", input: ["a"] },
        ],
      },
    },
    null,
    "a string",
    result({}),
  ]);
  assert.deepEqual(printed, ["[turn 1] tool 7", "[turn 1] tool "]);
  assert.equal(outputs["lane-class"], "");
  assert.equal(records[0].class, "");
});

test("run prints the live view inside the stop-commands block, by default", async () => {
  const dir = path.join(root, "run-live");
  const env = runEnv(dir, { LANE_API_KEY: "", LANE_SUBSCRIPTION_TOKEN: TOKEN });
  env.FAKE_SUB = legFile(dir, "sub.jsonl", TURNS);
  env.FAKE_SUB_EXIT = "0";
  const lines = await captureStdout(() => run(env));
  const opened = lines.findIndex((l) => l.startsWith("::stop-commands::"));
  const closed = lines.indexOf(
    `::${lines[opened].slice("::stop-commands::".length)}::`,
  );
  const live = lines
    .map((l, i) => [l, i])
    .filter(([l]) => l.startsWith("[turn "));
  assert.equal(live.length, 5);
  for (const [line, at] of live) assert.ok(at > opened && at < closed, line);

  const offDir = path.join(root, "run-live-off");
  const offEnv = runEnv(offDir, {
    LANE_API_KEY: "",
    LANE_SUBSCRIPTION_TOKEN: TOKEN,
    LANE_LIVE_LOG: "false",
  });
  offEnv.FAKE_SUB = legFile(offDir, "sub.jsonl", TURNS);
  offEnv.FAKE_SUB_EXIT = "0";
  const offLines = await captureStdout(() => run(offEnv));
  assert.equal(
    offLines.some((l) => l.startsWith("[turn ")),
    false,
  );
});

test("readConfig turns the live view on by default, off with false, and refuses other values", async () => {
  for (const value of [undefined, "", "true", " true "]) {
    assert.equal(
      readConfig(configEnv({ LANE_LIVE_LOG: value })).liveLog,
      true,
      String(value),
    );
  }
  assert.equal(
    readConfig(configEnv({ LANE_LIVE_LOG: "false" })).liveLog,
    false,
  );
  for (const value of ["no", "False", "0"]) {
    assert.throws(
      () => readConfig(configEnv({ LANE_LIVE_LOG: value })),
      (error) =>
        error instanceof LaneError &&
        error.message ===
          `live-log ${JSON.stringify(value)} is not true, false or empty`,
      value,
    );
  }
});

test("the live-log option defaults to true and reaches the run step of run-claude-cli", async () => {
  const cli = readAction("run-claude-cli");
  const step = cli.runs.steps.find((s) => s.id === "run");
  assert.equal(step.env.LANE_LIVE_LOG, "true");
  assert.equal(step.env.OPTIONS_JSON, `\${{ inputs.options-json }}`);
});

test("lane.cjs exports judgeLeg and linesToMessages for the plugin-eval handoff", () => {
  const lane = require("./lane.cjs");
  assert.equal(typeof lane.judgeLeg, "function");
  assert.equal(typeof lane.linesToMessages, "function");
  assert.deepEqual(
    lane.linesToMessages('{"type":"system"}\nnot json\n{"type":"result"}\n'),
    [{ type: "system" }, { type: "result" }],
  );
});

function slashCli(slashCommands) {
  const spawned = [];
  const spawn = () => {
    const child = fakeChild();
    child.input = "";
    child.stdin.on("data", (chunk) => {
      child.input += chunk;
    });
    spawned.push(child);
    process.nextTick(() => {
      const init = {
        type: "system",
        subtype: "init",
        ...(slashCommands === undefined
          ? {}
          : { slash_commands: slashCommands }),
      };
      child.lines([init]);
      setTimeout(() => {
        child.lines([result({ result: `ran ${spawned.length}` })]);
        child.exit(0);
      }, 20);
    });
    return child;
  };
  return { spawn, spawned };
}

const nativeConfig = (dir) => {
  const fallbackPromptFile = path.join(dir, "fallback-prompt.md");
  fs.writeFileSync(fallbackPromptFile, "Invoke the skill.\n");
  return { requireSlashCommand: "code-review", fallbackPromptFile };
};

test("a leg whose init lists the required command runs its prompt once and reports listed", async () => {
  const cli = slashCli(["review:code-review", "code-review"]);
  const { outputs } = await runCase({
    key: SUCCESS,
    spawn: cli.spawn,
    configFor: nativeConfig,
  });
  assert.equal(cli.spawned.length, 1);
  assert.deepEqual(cli.spawned[0].signals, []);
  assert.match(cli.spawned[0].input, /Fix the failing check\./u);
  assert.equal(outputs["slash-command"], "listed");
  assert.equal(outputs["lane-class"], "");
});

test("a leg whose init does not list the required command is stopped there and runs the fallback prompt", async () => {
  for (const slash of [["review:code-review"], undefined]) {
    const cli = slashCli(slash);
    const { outputs, records } = await runCase({
      key: SUCCESS,
      spawn: cli.spawn,
      configFor: nativeConfig,
    });
    assert.equal(cli.spawned.length, 2);
    assert.deepEqual(
      cli.spawned[0].signals,
      ["SIGINT"],
      "the first CLI stops at its init",
    );
    assert.match(cli.spawned[0].input, /Fix the failing check\./u);
    assert.match(
      cli.spawned[1].input,
      /^You run unattended\.\n\nThis run is stopped at 8 turns\.[^\n]*\n\nInvoke the skill\.\n$/u,
    );
    assert.deepEqual(cli.spawned[1].signals, []);
    assert.equal(outputs["slash-command"], "missing");
    assert.equal(outputs["lane-class"], "");
    assert.equal(records.length, 1);
    const messages = JSON.parse(
      fs.readFileSync(outputs["execution-file"], "utf8"),
    );
    assert.equal(
      messages.at(-1).result,
      "ran 2",
      "the execution file is the fallback run's",
    );
  }
});

test("without require-slash-command the leg runs once and sets no slash-command output", async () => {
  const cli = slashCli([]);
  const { outputs } = await runCase({ key: SUCCESS, spawn: cli.spawn });
  assert.equal(cli.spawned.length, 1);
  assert.equal("slash-command" in outputs, false);
});

test("readConfig takes require-slash-command and fallback-prompt-file together or not at all", () => {
  const fallback = path.join(root, "config-fallback.md");
  fs.writeFileSync(fallback, "Fall back.\n");
  const none = readConfig(configEnv());
  assert.equal("requireSlashCommand" in none, false);
  const both = readConfig(
    configEnv({
      LANE_REQUIRE_SLASH_COMMAND: "code-review",
      LANE_FALLBACK_PROMPT_FILE: fallback,
    }),
  );
  assert.equal(both.requireSlashCommand, "code-review");
  assert.equal(both.fallbackPromptFile, fallback);
  for (const [overrides, pattern] of [
    [{ LANE_REQUIRE_SLASH_COMMAND: "code-review" }, /together/u],
    [{ LANE_FALLBACK_PROMPT_FILE: fallback }, /together/u],
    [
      {
        LANE_REQUIRE_SLASH_COMMAND: "code review",
        LANE_FALLBACK_PROMPT_FILE: fallback,
      },
      /not a command name/u,
    ],
    [
      {
        LANE_REQUIRE_SLASH_COMMAND: "code-review",
        LANE_FALLBACK_PROMPT_FILE: path.join(root, "absent.md"),
      },
      /does not exist/u,
    ],
  ]) {
    assert.throws(
      () => readConfig(configEnv(overrides)),
      pattern,
      JSON.stringify(overrides),
    );
  }
});
