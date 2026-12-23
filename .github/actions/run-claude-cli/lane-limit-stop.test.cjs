"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { fakeChild } = require("./fake-child.cjs");
const {
  SESSION_LIMIT,
  SUCCESS,
  TOKEN_NAME,
  WARNED_THROTTLE,
  result,
  runCase,
} = require("./lane-test-helpers.cjs");

test("a subscription limit stop is rate-limit with the rejected window's reset", async () => {
  const { outputs } = await runCase({ sub: SESSION_LIMIT });
  assert.equal(outputs["lane-class"], "rate-limit");
  assert.equal(outputs["lane-resets"], "2026-01-01T00:00:00Z");
  assert.equal(outputs.credential, TOKEN_NAME);
});

function rejectedThenHang(rateLimitType, resetsAt) {
  return [
    { type: "system", subtype: "init" },
    {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt, rateLimitType },
    },
  ];
}

test("a subscription leg that times out after a rejected window is a limit stop and hands off", async () => {
  for (const [window, resetsAt, iso] of [
    ["seven_day", 1767830400, "2026-01-08T00:00:00Z"],
    ["five_hour", 1767225600, "2026-01-01T00:00:00Z"],
  ]) {
    const { outputs, records } = await runCase({
      sub: rejectedThenHang(window, resetsAt),
      fallbackReady: true,
      hang: true,
      legTimeoutMs: 1,
    });
    assert.equal(outputs["lane-class"], "rate-limit", window);
    assert.equal(outputs["lane-resets"], iso, window);
    assert.equal(outputs.handoff, "true", window);
    assert.equal(outputs["handoff-reason"], "limit-stop", window);
    assert.equal(records[0].next, "fallback", window);
  }
});

test("a subscription leg stopped by its timeout before its CLI prints a rejected window stays timeout", async () => {
  const { outputs, records } = await runCase({
    sub: rejectedThenHang("five_hour", 1767225600),
    fallbackReady: true,
    extraEnv: { FAKE_SUB_SLEEP: "1" },
    legTimeoutMs: 300,
  });
  assert.equal(outputs["lane-class"], "timeout");
  assert.equal(outputs.handoff, "false");
  assert.equal(records[0].next, null);
});

test("a subscription leg that times out with no rejected window stays timeout and does not hand off", async () => {
  for (const [name, sub] of [
    ["no event", [{ type: "system", subtype: "init" }]],
    ["warning only", WARNED_THROTTLE.filter((m) => m.type !== "result")],
  ]) {
    const { outputs, records } = await runCase({
      sub,
      fallbackReady: true,
      hang: true,
      legTimeoutMs: 1,
    });
    assert.equal(outputs["lane-class"], "timeout", name);
    assert.equal(outputs["lane-resets"], "", name);
    assert.equal(outputs.handoff, "false", name);
    assert.equal(records[0].next, null, name);
  }
});

test("a subscription leg that times out after a rejection that no longer holds stays timeout and does not hand off", async () => {
  const assistant = {
    type: "assistant",
    message: { content: [{ type: "text", text: "Still working." }] },
  };
  for (const [name, sub] of [
    [
      "rejected then allowed",
      [
        ...rejectedThenHang("seven_day_opus", 1767830400),
        {
          type: "rate_limit_event",
          rate_limit_info: { status: "allowed", rateLimitType: "five_hour" },
        },
        assistant,
        assistant,
      ],
    ],
    [
      "rejected then assistant message",
      [...rejectedThenHang("seven_day_opus", 1767830400), assistant],
    ],
  ]) {
    const { outputs, records } = await runCase({
      sub,
      fallbackReady: true,
      hang: true,
      legTimeoutMs: 1,
    });
    assert.equal(outputs["lane-class"], "timeout", name);
    assert.equal(outputs["lane-resets"], "", name);
    assert.equal(outputs.handoff, "false", name);
    assert.equal(records[0].next, null, name);
  }
});

test("a subscription leg that fails unnamed after a rejected window is a limit stop and hands off", async () => {
  const { outputs, records } = await runCase({
    sub: rejectedThenHang("seven_day", 1767830400),
    fallbackReady: true,
  });
  assert.equal(outputs["lane-class"], "rate-limit");
  assert.equal(outputs["lane-resets"], "2026-01-08T00:00:00Z");
  assert.equal(outputs.handoff, "true");
  assert.equal(outputs["handoff-reason"], "limit-stop");
  assert.equal(records[0].next, "fallback");
});

test("the fallback leg that times out after a rejected window is a limit stop that hands off nothing", async () => {
  const { outputs, records } = await runCase({
    fallback: rejectedThenHang("seven_day", 1767830400),
    fallbackReady: true,
    hang: true,
    legTimeoutMs: 1,
  });
  assert.equal(outputs["lane-class"], "rate-limit");
  assert.equal(outputs["lane-resets"], "2026-01-08T00:00:00Z");
  assert.equal(outputs.handoff, "false");
  assert.equal(outputs["handoff-reason"], "");
  assert.equal(records[0].next, null);
});

test("a key leg that times out after a rejected window keeps class timeout", async () => {
  const { outputs } = await runCase({
    key: rejectedThenHang("seven_day", 1767830400),
    fallbackReady: true,
    hang: true,
    legTimeoutMs: 1,
  });
  assert.equal(outputs["lane-class"], "timeout");
  assert.equal(outputs.handoff, "false");
});

function waitingCli(messages, { exitCode = 1, onSpawn = () => {} } = {}) {
  const spawned = [];
  const spawn = () => {
    const child = fakeChild();
    spawned.push(child);
    onSpawn();
    process.nextTick(() => child.lines(messages));
    setTimeout(() => child.exit(exitCode), 200);
    return child;
  };
  return { spawn, spawned };
}

const RETRY_429 = {
  type: "system",
  subtype: "api_retry",
  attempt: 1,
  retry_delay_ms: 1800000,
  error_status: 429,
  error: "rate_limit",
};

function waitingOn(rateLimitType, resetsAt) {
  return [...rejectedThenHang(rateLimitType, resetsAt), RETRY_429];
}

const RESET_2030 = 1893456000;

const RESET_2030_ISO = "2030-01-01T00:00:00Z";

const HOUR_BEFORE = () => new Date("2029-12-31T23:00:00Z");

const TWENTY_MINUTES_BEFORE = () => new Date("2029-12-31T23:40:00Z");

const CAP_BEFORE = () => new Date("2029-12-31T23:30:00Z");

test("a rejected usage limit that resets past the wait cap stops a subscription leg at once and hands off as a limit stop", async () => {
  const cli = waitingCli(waitingOn("seven_day", RESET_2030));
  const { outputs, records } = await runCase({
    sub: SUCCESS,
    fallbackReady: true,
    spawn: cli.spawn,
    now: HOUR_BEFORE,
  });
  assert.deepEqual(
    cli.spawned[0].signals,
    ["SIGINT"],
    "the leg is stopped with SIGINT",
  );
  assert.equal(outputs["lane-class"], "rate-limit");
  assert.equal(outputs["lane-resets"], RESET_2030_ISO);
  assert.equal(outputs.handoff, "true");
  assert.equal(outputs["handoff-reason"], "limit-stop");
  assert.equal(records[0].next, "fallback");
  assert.equal(records[0].resets, RESET_2030_ISO);
});

test("a far-reset event split across stdout chunks still stops the leg", async () => {
  const event = `${JSON.stringify(rejectedThenHang("seven_day", RESET_2030)[1])}\n${JSON.stringify(RETRY_429)}\n`;
  const spawned = [];
  const spawn = () => {
    const child = fakeChild();
    spawned.push(child);
    process.nextTick(() => {
      child.write(event.slice(0, 20));
      setTimeout(() => child.write(event.slice(20)), 10);
    });
    setTimeout(() => child.exit(1), 200);
    return child;
  };
  const { outputs } = await runCase({
    sub: SUCCESS,
    fallbackReady: true,
    spawn,
    now: HOUR_BEFORE,
  });
  assert.deepEqual(spawned[0].signals, ["SIGINT"]);
  assert.equal(outputs["lane-resets"], RESET_2030_ISO);
  assert.equal(outputs["handoff-reason"], "limit-stop");
});

test("a real CLI waiting on a reset past the wait cap ends well before its own wait", async () => {
  const started = Date.now();
  const { outputs } = await runCase({
    sub: waitingOn("seven_day", RESET_2030),
    fallbackReady: true,
    hang: true,
    now: HOUR_BEFORE,
  });
  assert.ok(
    Date.now() - started < 4000,
    `ended after ${Date.now() - started} ms`,
  );
  assert.equal(outputs["handoff-reason"], "limit-stop");
});

test("a key leg stopped on a reset past the wait cap is a rate-limit stop that does not hand off", async () => {
  const cli = waitingCli(waitingOn("seven_day", RESET_2030));
  const { outputs, records } = await runCase({
    key: SUCCESS,
    fallbackReady: true,
    spawn: cli.spawn,
    now: HOUR_BEFORE,
  });
  assert.deepEqual(cli.spawned[0].signals, ["SIGINT"]);
  assert.equal(outputs["lane-class"], "rate-limit");
  assert.equal(outputs["lane-resets"], RESET_2030_ISO);
  assert.equal(outputs.handoff, "false");
  assert.equal(outputs["handoff-reason"], "");
  assert.equal(records[0].next, null);
});

test("a rejected usage limit that resets inside the wait cap, or at it, does not stop the leg", async () => {
  for (const [name, now] of [
    ["20 minutes before the reset", TWENTY_MINUTES_BEFORE],
    ["exactly the cap before the reset", CAP_BEFORE],
  ]) {
    const cli = waitingCli(waitingOn("seven_day", RESET_2030));
    const { outputs, records } = await runCase({
      sub: SUCCESS,
      fallbackReady: true,
      spawn: cli.spawn,
      now,
    });
    assert.deepEqual(cli.spawned[0].signals, [], name);
    assert.equal(records[0].exit_code, 1, name);
    assert.equal(outputs["lane-class"], "rate-limit", name);
    assert.equal(outputs["handoff-reason"], "limit-stop", name);
  }
});

test("a usage-limit event that is not rejected does not stop the leg, however far its reset", async () => {
  for (const status of ["allowed", "allowed_warning"]) {
    const cli = waitingCli(
      [
        { type: "system", subtype: "init" },
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status,
            resetsAt: RESET_2030,
            rateLimitType: "seven_day",
          },
        },
        result({}),
      ],
      { exitCode: 0 },
    );
    const { outputs } = await runCase({
      sub: SUCCESS,
      fallbackReady: true,
      spawn: cli.spawn,
      now: HOUR_BEFORE,
    });
    assert.deepEqual(cli.spawned[0].signals, [], status);
    assert.equal(outputs["lane-class"], "", status);
    assert.equal(outputs.handoff, "false", status);
  }
});

test("a 529 overload the CLI retries does not stop the leg early", async () => {
  const retry = {
    type: "system",
    subtype: "api_retry",
    error_status: 529,
    retry_delay_ms: 30000,
  };
  const cli = waitingCli([
    { type: "system", subtype: "init" },
    retry,
    retry,
    result({
      is_error: true,
      num_turns: 0,
      result: "API Error: 529 Overloaded",
      api_error_status: 529,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
    }),
  ]);
  const { outputs } = await runCase({
    sub: SUCCESS,
    fallbackReady: true,
    spawn: cli.spawn,
    now: HOUR_BEFORE,
  });
  assert.deepEqual(cli.spawned[0].signals, []);
  assert.equal(outputs["lane-class"], "overloaded");
  assert.equal(outputs.handoff, "false");
});

test("a far-reset rejection the CLI works past, or that no 429 retry follows, does not stop the leg", async () => {
  const assistant = {
    type: "assistant",
    message: { content: [{ type: "text", text: "Still working." }] },
  };
  const rejected = rejectedThenHang("seven_day_opus", RESET_2030);
  for (const [name, messages] of [
    ["assistant output, then success", [...rejected, assistant, result({})]],
    [
      "assistant output, then a 429 retry",
      [...rejected, assistant, RETRY_429, result({})],
    ],
    ["no retry, then success", [...rejected, result({})]],
    [
      "a later allowed event, then a 429 retry",
      [
        ...rejected,
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            resetsAt: RESET_2030,
            rateLimitType: "seven_day",
          },
        },
        RETRY_429,
        result({}),
      ],
    ],
  ]) {
    const cli = waitingCli(messages, { exitCode: 0 });
    const { outputs } = await runCase({
      sub: SUCCESS,
      fallbackReady: true,
      spawn: cli.spawn,
      now: HOUR_BEFORE,
    });
    assert.deepEqual(cli.spawned[0].signals, [], name);
    assert.equal(outputs["handoff-reason"], "", name);
  }
});

test("a leg stopped on a far reset still has its step files put back", async () => {
  let output;
  const original = "cli-version=2.1.302\n";
  const cli = waitingCli(waitingOn("seven_day", RESET_2030), {
    onSpawn: () => {
      fs.chmodSync(output, 0o644);
      fs.appendFileSync(output, "lane-class=credit-stop\n");
    },
  });
  const { outputs } = await runCase({
    sub: SUCCESS,
    fallbackReady: true,
    spawn: cli.spawn,
    now: HOUR_BEFORE,
    prepare: (dir) => {
      output = path.join(dir, "output");
      fs.writeFileSync(output, original);
      return { GITHUB_OUTPUT: output };
    },
  });
  assert.deepEqual(cli.spawned[0].signals, ["SIGINT"]);
  assert.equal(fs.readFileSync(output, "utf8"), original);
  assert.equal(outputs["handoff-reason"], "limit-stop");
});
