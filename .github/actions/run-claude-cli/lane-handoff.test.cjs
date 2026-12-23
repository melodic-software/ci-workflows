"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const {
  AUTH,
  CREDIT_STOP,
  FALLBACK_NAME,
  HANG_LEG_TIMEOUT_MS,
  KEY_NAME,
  PERMISSION_TEXT,
  REQUEST_ID,
  SESSION_LIMIT,
  SUCCESS,
  THROTTLE,
  TOKEN_NAME,
  WARNED_THROTTLE,
  authLeg,
  result,
  runCase,
} = require("./lane-test-helpers.cjs");

const TIER_CAP = [
  { type: "system", subtype: "init" },
  {
    type: "assistant",
    error: "rate_limit",
    message: {
      content: [
        {
          type: "text",
          text: "API Error: 429 You have reached your API usage limits: your organization has crossed its monthly API usage threshold, set based on your organization's API tier. You will regain access on 2026-09-01 at 00:00 UTC.",
        },
      ],
    },
  },
  result({
    is_error: true,
    num_turns: 0,
    result:
      "API Error: 429 You have reached your API usage limits. You will regain access on 2026-09-01 at 00:00 UTC.",
    api_error_status: 429,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
  }),
];

const MAX_TURNS = [
  result({
    subtype: "error_max_turns",
    is_error: true,
    num_turns: 9,
    errors: [],
  }),
];

test("a key-leg credit stop ends the run with lane-class credit-stop and runs no second leg", async () => {
  const { outputs, calls, records } = await runCase({ key: CREDIT_STOP });
  assert.deepEqual(
    calls.map((c) => [c.leg, c.seen]),
    [["KEY", ["ANTHROPIC_API_KEY"]]],
  );
  assert.equal(outputs["lane-class"], "credit-stop");
  assert.equal(outputs.handoff, "true");
  assert.equal(outputs.credential, KEY_NAME);
  assert.deepEqual(
    records.map((r) => [r.leg, r.secret, r.class, r.next]),
    [[1, KEY_NAME, "credit-stop", "subscription"]],
  );
});

test("a tier spend cap is a credit stop too, with its reset", async () => {
  const { outputs, calls, records } = await runCase({ key: TIER_CAP });
  assert.equal(calls.length, 1);
  assert.equal(records[0].class, "credit-stop");
  assert.equal(outputs["lane-class"], "credit-stop");
  assert.equal(outputs["lane-resets"], "2026-09-01T00:00:00Z");
});

test("a credit-stop-shaped failure on the subscription leg is never credit-stop", async () => {
  const { outputs, calls } = await runCase({ sub: CREDIT_STOP });
  assert.deepEqual(
    calls.map((c) => [c.leg, c.seen]),
    [["SUB", ["CLAUDE_CODE_OAUTH_TOKEN"]]],
  );
  assert.notEqual(outputs["lane-class"], "credit-stop");
  assert.notEqual(outputs["lane-class"], "");
  assert.equal(outputs.credential, TOKEN_NAME);
});

test("a rejected key hands off to the subscription job and keeps class auth", async () => {
  const { outputs, calls, records } = await runCase({ key: AUTH });
  assert.deepEqual(
    calls.map((c) => c.leg),
    ["KEY"],
  );
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "true");
  assert.equal(outputs.credential, KEY_NAME);
  assert.deepEqual(
    records.map((r) => [r.class, r.next]),
    [["auth", "subscription"]],
  );
});

test("a key refused with 401 or 402 hands off and keeps class auth", async () => {
  for (const status of [401, 402]) {
    const { outputs, records } = await runCase({ key: authLeg({ status }) });
    assert.equal(outputs["lane-class"], "auth", String(status));
    assert.equal(outputs.handoff, "true", String(status));
    assert.equal(records[0].next, "subscription", String(status));
  }
});

test("a 403 does not hand off and records its error type, code and request id", async () => {
  const { outputs, records } = await runCase({
    key: authLeg({ status: 403, text: PERMISSION_TEXT }),
  });
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "false");
  const [record] = records;
  assert.equal(record.next, null);
  assert.deepEqual(
    [
      record.api_error_status,
      record.error_type,
      record.error_code,
      record.request_id,
    ],
    [403, "permission_error", "workspace_access_denied", REQUEST_ID],
  );
});

test("a 403 with credit-stop text and SDK error is not a credit stop and does not hand off", async () => {
  for (const error of ["billing_error", "invalid_request"]) {
    const { outputs, records } = await runCase({
      key: [
        {
          type: "assistant",
          error,
          api_error_status: 403,
          message: {
            content: [{ type: "text", text: "Your credit balance is too low" }],
          },
        },
        ...authLeg({
          status: 403,
          text: `Your credit balance is too low. ${PERMISSION_TEXT}`,
        }),
      ],
    });
    assert.equal(outputs["lane-class"], "auth", error);
    assert.equal(outputs.handoff, "false", error);
    assert.equal(records[0].next, null, error);
    assert.deepEqual(
      [
        records[0].api_error_status,
        records[0].error_type,
        records[0].request_id,
      ],
      [403, "permission_error", REQUEST_ID],
      error,
    );
  }
});

test("a 403 with model output records no error facts from its text", async () => {
  const { records } = await runCase({
    key: authLeg({ status: 403, text: PERMISSION_TEXT, outputTokens: 5 }),
  });
  assert.deepEqual(
    [records[0].error_type, records[0].error_code, records[0].request_id],
    [null, null, null],
  );
});

test("a 403 whose errors[] text names authentication_error still does not hand off", async () => {
  const { outputs } = await runCase({
    key: authLeg({
      status: 403,
      errors: ['{"type":"error","error":{"type":"authentication_error"}}'],
    }),
  });
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "false");
});

test("a 401 whose errors[] text names another type still hands off by its status", async () => {
  const { outputs } = await runCase({
    key: authLeg({
      status: 401,
      errors: ['{"type":"error","error":{"type":"permission_error"}}'],
    }),
  });
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "true");
});

test("permission_error in errors[] text alone, with no numeric status, does not hand off", async () => {
  const { outputs, records } = await runCase({
    key: authLeg({
      errors: [
        'model text: {"type":"error","error":{"type":"permission_error"}}',
      ],
    }),
  });
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "false");
  assert.equal(records[0].next, null);
});

test("a rejected subscription token, the last leg, hands off nothing", async () => {
  const { outputs, records } = await runCase({ sub: AUTH });
  assert.equal(outputs["lane-class"], "auth");
  assert.equal(outputs.handoff, "false");
  assert.equal(records[0].next, null);
});

test("a key leg hands off on no other failure class", async () => {
  for (const [name, key, extra] of [
    ["max-turns", MAX_TURNS, {}],
    ["rate-limit", SESSION_LIMIT, {}],
    ["timeout", SUCCESS, { keySleep: true, legTimeoutMs: HANG_LEG_TIMEOUT_MS }],
  ]) {
    const { outputs, records } = await runCase({ key, ...extra });
    assert.equal(outputs["lane-class"], name, name);
    assert.equal(outputs.handoff, "false", name);
    assert.equal(records[0].next, null, name);
  }
});

test("a key leg's handoff names its reason: credit-stop or auth", async () => {
  assert.equal(
    (await runCase({ key: CREDIT_STOP })).outputs["handoff-reason"],
    "credit-stop",
  );
  assert.equal(
    (await runCase({ key: AUTH })).outputs["handoff-reason"],
    "auth",
  );
  assert.equal(
    (await runCase({ key: SESSION_LIMIT })).outputs["handoff-reason"],
    "",
  );
});

test("with a fallback ready, a subscription leg hands off on a limit stop, a credit stop or a 401 or 402", async () => {
  for (const [name, sub, reason, laneClass] of [
    ["limit stop", SESSION_LIMIT, "limit-stop", "rate-limit"],
    ["credit stop", CREDIT_STOP, "credit-stop", "other"],
    ["401", authLeg({ status: 401 }), "auth", "auth"],
    ["402", authLeg({ status: 402 }), "auth", "auth"],
  ]) {
    const { outputs, records } = await runCase({ sub, fallbackReady: true });
    assert.equal(outputs.handoff, "true", name);
    assert.equal(outputs["handoff-reason"], reason, name);
    assert.equal(outputs["lane-class"], laneClass, name);
    assert.equal(outputs.credential, TOKEN_NAME, name);
    assert.equal(records[0].next, "fallback", name);
  }
});

test("with a fallback ready, a subscription leg hands off on no other stop", async () => {
  for (const [name, sub, extra] of [
    ["403", authLeg({ status: 403, text: PERMISSION_TEXT }), {}],
    ["throttle", THROTTLE, {}],
    ["warning only", WARNED_THROTTLE, {}],
    ["max-turns", MAX_TURNS, {}],
    ["success", SUCCESS, {}],
  ]) {
    const { outputs, records } = await runCase({
      sub,
      fallbackReady: true,
      ...extra,
    });
    assert.equal(outputs.handoff, "false", name);
    assert.equal(outputs["handoff-reason"], "", name);
    assert.equal(records[0].next, null, name);
  }
});

test("a key leg hands off only to the subscription job, fallback ready or not", async () => {
  for (const [name, key, reason] of [
    ["limit stop", SESSION_LIMIT, ""],
    ["credit stop", CREDIT_STOP, "credit-stop"],
    ["401", AUTH, "auth"],
  ]) {
    const { outputs, records } = await runCase({ key, fallbackReady: true });
    assert.equal(outputs["handoff-reason"], reason, name);
    assert.equal(records[0].next, reason === "" ? null : "subscription", name);
  }
});

test("with handoff-only, a last subscription leg hands off on the same stops and names no next leg", async () => {
  for (const [name, sub, reason, laneClass] of [
    ["limit stop", SESSION_LIMIT, "limit-stop", "rate-limit"],
    ["credit stop", CREDIT_STOP, "credit-stop", "other"],
    ["401", authLeg({ status: 401 }), "auth", "auth"],
    ["402", authLeg({ status: 402 }), "auth", "auth"],
  ]) {
    const { outputs, records } = await runCase({
      sub,
      fallbackReady: true,
      handoffOnly: true,
    });
    assert.equal(outputs.handoff, "true", name);
    assert.equal(outputs["handoff-reason"], reason, name);
    assert.equal(outputs["lane-class"], laneClass, name);
    assert.equal(records[0].next, null, name);
  }
  const permission = await runCase({
    sub: authLeg({ status: 403, text: PERMISSION_TEXT }),
    fallbackReady: true,
    handoffOnly: true,
  });
  assert.equal(permission.outputs.handoff, "false", "403");
  const key = await runCase({
    key: CREDIT_STOP,
    fallbackReady: true,
    handoffOnly: true,
  });
  assert.equal(key.outputs["handoff-reason"], "credit-stop", "key leg");
  assert.equal(key.records[0].next, "subscription", "key leg");
});

test("with no fallback ready, a subscription leg stops as before", async () => {
  for (const [name, sub, laneClass] of [
    ["limit stop", SESSION_LIMIT, "rate-limit"],
    ["credit stop", CREDIT_STOP, "other"],
    ["401", AUTH, "auth"],
  ]) {
    const { outputs, records } = await runCase({ sub });
    assert.equal(outputs.handoff, "false", name);
    assert.equal(outputs["handoff-reason"], "", name);
    assert.equal(outputs["lane-class"], laneClass, name);
    assert.equal(records[0].next, null, name);
  }
});

test("the fallback leg runs on the fallback secret and never hands off", async () => {
  for (const fallback of [SESSION_LIMIT, AUTH, CREDIT_STOP]) {
    const { outputs, records, calls } = await runCase({
      fallback,
      fallbackReady: true,
    });
    assert.deepEqual(
      calls.map((c) => c.seen),
      [["CLAUDE_CODE_OAUTH_TOKEN"]],
    );
    assert.equal(outputs.handoff, "false");
    assert.equal(outputs["handoff-reason"], "");
    assert.equal(outputs.credential, FALLBACK_NAME);
    assert.deepEqual(
      [records[0].credential, records[0].secret, records[0].next],
      ["fallback", FALLBACK_NAME, null],
    );
  }
  assert.equal(
    (await runCase({ fallback: SUCCESS })).outputs["lane-class"],
    "",
  );
});

test("max-turns and timeout on the key leg end the run with their class", async () => {
  const maxTurns = await runCase({ key: MAX_TURNS });
  assert.equal(maxTurns.calls.length, 1);
  assert.equal(maxTurns.outputs["lane-class"], "max-turns");
  const timedOut = await runCase({
    key: SUCCESS,
    keySleep: true,
    legTimeoutMs: HANG_LEG_TIMEOUT_MS,
  });
  assert.equal(timedOut.outputs["lane-class"], "timeout");
  assert.equal(timedOut.records.length, 1);
});

test("a key-leg success writes the outputs from that leg", async () => {
  const { outputs, calls } = await runCase({ key: SUCCESS });
  assert.deepEqual(
    calls.map((c) => c.leg),
    ["KEY"],
  );
  assert.deepEqual(outputs, {
    "lane-class": "",
    handoff: "false",
    "lane-resets": "",
    "lane-turns": "3",
    "lane-models": "claude-sonnet-5",
    credential: KEY_NAME,
    "handoff-reason": "",
    "execution-file": outputs["execution-file"],
  });
  const messages = JSON.parse(
    fs.readFileSync(outputs["execution-file"], "utf8"),
  );
  assert.equal(messages.at(-1).type, "result");
});
