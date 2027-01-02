"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { laneReport, recordText } = require("./classify.cjs");
const { schema, schemaErrors } = require("./record-schema.cjs");

function recordOf(run, inputs) {
  return laneReport(run, { laneId: "pr-review", outcome: "failure", ...inputs }).record;
}

function successReport(run, inputs) {
  return laneReport(run, {
    laneId: "pr-review",
    outcome: "success",
    credential: "CLAUDE_CODE_OAUTH_TOKEN",
    ...inputs,
  });
}

const LONG_MODELS = Array.from({ length: 8 }, (_, i) => `${"m".repeat(99)}${i}`);
const MOST = Number.MAX_SAFE_INTEGER;
const LONG_USAGE = { input: MOST, output: MOST, cacheRead: MOST, cacheCreation: MOST };
const LONG_WINDOWS = Object.fromEntries(
  ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "overage"].map((window) => [
    window,
    { utilization: 0.99, resetsAt: "2026-01-01T00:00:00Z", status: "allowed_warning" },
  ]),
);
const LONG_CREDENTIAL = `${"R".repeat(76)}_CLAUDE_CODE_OAUTH_TOKEN`;

test("record facts: resets only on a limit stop, unknown and malformed values omitted", () => {
  const run = {
    turns: 16,
    models: ["claude-sonnet-5"],
    resetsAt: "2026-01-01T00:00:00Z",
    resetsWindow: "seven_day",
  };
  const credential = "CLAUDE_CODE_OAUTH_TOKEN";
  const limited = recordOf(run, { failureClass: "rate-limit", maxTurns: "15", credential });
  assert.deepEqual(limited.resets, { at: "2026-01-01T00:00:00Z", window: "seven_day" });
  assert.equal(limited.turns, 16);
  assert.equal(limited.maxTurns, 15);
  assert.deepEqual(limited.models, ["claude-sonnet-5"]);
  const auth = recordOf(run, { failureClass: "auth", maxTurns: "15", credential });
  assert.equal("resets" in auth, false);
  assert.equal(auth.maxTurns, 15);
  const capless = recordOf(
    { turns: 0, models: [], resetsAt: null },
    { maxTurns: "15; x", credential },
  );
  assert.equal("maxTurns" in capless, false);
  assert.equal(capless.turns, 0);
  for (const forged of ["value-not-a-name", "lower_case"]) {
    const { record, missing } = successReport(
      { turns: 1, models: [], resetsAt: null },
      { credential: forged },
    );
    assert.equal(record, null, forged);
    assert.deepEqual(missing, ["credential"], forged);
  }
});

test("record facts: a fallback reason rides on the record only from its vocabulary", () => {
  const run = { turns: 4, models: [], resetsAt: null };
  const credential = "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN";
  for (const reason of ["credit-stop", "no-key", "auth", "api-keys-disabled"]) {
    assert.deepEqual(
      recordOf(run, { credential, fallbackReason: reason }).fallback,
      { reason },
      reason,
    );
  }
  const fallback = recordOf(run, {
    credential: "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
    fallbackReason: "limit-stop",
  });
  assert.deepEqual(fallback.fallback, { reason: "limit-stop" });
  assert.equal(fallback.credential.role, "FALLBACK");
  for (const forged of ["", "Auth", "Credit-Stop", " no-key", "credit-stop\n::error::x"]) {
    assert.equal(
      "fallback" in recordOf(run, { credential, fallbackReason: forged }),
      false,
      JSON.stringify(forged),
    );
  }
});

test("record facts: error facts ride on the record only on a failure", () => {
  const run = {
    turns: 1,
    models: [],
    errorType: "permission_error",
    errorCode: "workspace_access_denied",
    requestId: "req_fake0000000000000000",
  };
  const credential = "AUTOMATIONS_CLAUDE_API_KEY";
  assert.deepEqual(recordOf(run, { failureClass: "auth", credential }).error, {
    type: "permission_error",
    code: "workspace_access_denied",
    requestId: "req_fake0000000000000000",
  });
  assert.equal("error" in recordOf(run, { outcome: "success", credential }), false);
});

test("lane record: the credential's kind and role come from the secret name", () => {
  const run = { turns: null, models: [] };
  for (const [secret, expected] of [
    [
      "AUTOMATIONS_CLAUDE_API_KEY",
      { secret: "AUTOMATIONS_CLAUDE_API_KEY", kind: "api-key", role: "AUTOMATIONS" },
    ],
    [
      "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN",
      { secret: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth-token", role: "AUTOMATIONS" },
    ],
    [
      "PR_REVIEW_CLAUDE_CODE_OAUTH_TOKEN",
      { secret: "PR_REVIEW_CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth-token", role: "PR_REVIEW" },
    ],
    ["CLAUDE_CODE_OAUTH_TOKEN", { secret: "CLAUDE_CODE_OAUTH_TOKEN", kind: "oauth-token" }],
  ]) {
    const { record, missing } = successReport(run, { credential: secret });
    assert.deepEqual(missing, [], secret);
    assert.deepEqual(record.credential, expected, secret);
  }
  for (const secret of [
    "CLAUDE_API_KEY",
    "ANTHROPIC_API_KEY",
    "GITHUB_TOKEN",
    "automations_claude_api_key",
    "fallback-claude-code-oauth-token",
    "",
  ]) {
    const { record, missing } = successReport(run, { credential: secret });
    assert.equal(record, null, secret);
    assert.deepEqual(missing, ["credential"], secret);
  }
});

test("lane record: a lane id outside the pattern writes no record", () => {
  const run = { turns: null, models: [] };
  for (const laneId of ["", "Pr-review", "-pr-review", "pr_review", "a".repeat(65)]) {
    const { record, missing } = successReport(run, { laneId });
    assert.equal(record, null, laneId);
    assert.deepEqual(missing, ["lane-id"], laneId);
  }
  assert.notEqual(successReport(run, { laneId: "a".repeat(64) }).record, null);
});

test("lane record: error facts, resets and max turns on a failure; at most 8 models", () => {
  const record = recordOf(
    {
      turns: 1,
      models: ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"],
      resetsAt: "2026-01-01T00:00:00Z",
      resetsWindow: null,
      errorType: "permission_error",
      errorCode: null,
      requestId: "req_fake0000000000000000",
    },
    {
      laneId: "intake-triage",
      failureClass: "auth",
      maxTurns: "30",
      credential: "AUTOMATIONS_CLAUDE_API_KEY",
    },
  );
  assert.deepEqual(record, {
    v: 1,
    lane: "intake-triage",
    outcome: "failure",
    class: "auth",
    credential: { secret: "AUTOMATIONS_CLAUDE_API_KEY", kind: "api-key", role: "AUTOMATIONS" },
    error: { type: "permission_error", requestId: "req_fake0000000000000000" },
    turns: 1,
    maxTurns: 30,
    models: ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"],
  });
  const limited = recordOf(
    { turns: null, models: [], resetsAt: "2026-01-01T00:00:00Z", resetsWindow: "five_hour" },
    { failureClass: "rate-limit", credential: "CLAUDE_CODE_OAUTH_TOKEN" },
  );
  assert.deepEqual(limited.resets, { at: "2026-01-01T00:00:00Z", window: "five_hour" });
});

test("lane record: past 1,024 characters the models list is dropped", () => {
  assert.equal(LONG_CREDENTIAL.length, 100);
  const { record } = successReport(
    { turns: 1, costUsd: 0.5, models: LONG_MODELS },
    { credential: LONG_CREDENTIAL },
  );
  assert.equal("models" in record, false);
  assert.equal(record.costUsd, 0.5);
  assert.equal(record.credential.role, "R".repeat(76));
  assert.equal(record.turns, 1);
  const text = recordText(record);
  assert.ok(text.startsWith("lane-outcome {"));
  assert.ok(text.length <= "lane-outcome ".length + 1024);
  assert.equal(recordText(null), "");
});

test("lane record: costUsd rides on every outcome and is omitted when unknown", () => {
  const ok = successReport({ turns: 3, costUsd: 0.5, models: [] });
  assert.equal(ok.record.costUsd, 0.5);
  const stopped = recordOf(
    { turns: 1, costUsd: 0, models: [] },
    {
      laneId: "intake-triage",
      failureClass: "credit-stop",
      credential: "AUTOMATIONS_CLAUDE_API_KEY",
    },
  );
  assert.equal(stopped.costUsd, 0);
  const unknown = successReport({ turns: 3, models: [] });
  assert.equal("costUsd" in unknown.record, false);
});

test("lane record: usage and windows ride on the record", () => {
  const usage = { input: 12, output: 3400, cacheRead: 2_345_678, cacheCreation: 9100 };
  const windows = {
    five_hour: { utilization: 0.82, resetsAt: "2026-01-01T00:00:00Z", status: "allowed_warning" },
  };
  const { record } = successReport({ turns: 3, models: [], usage, windows });
  assert.deepEqual(record.usage, usage);
  assert.deepEqual(record.windows, windows);
  const bare = successReport({ turns: 3, models: [], usage: null, windows: null }).record;
  assert.equal("usage" in bare || "windows" in bare, false);
});

test("lane record: the starts ride on the record and go last when it is too long", () => {
  const starts = { started: 9, completed: 7, failed: 1, stopped: 1 };
  const run = { turns: 19, models: LONG_MODELS, subagents: starts, workflows: starts };
  const { record } = successReport(run);
  assert.deepEqual([record.subagents, record.workflows], [starts, starts]);
  assert.equal("models" in record, false);
  assert.deepEqual(schemaErrors(schema, record), []);
  const inputs = { laneId: "l".repeat(64), credential: LONG_CREDENTIAL };
  const errors = { errorCode: "c".repeat(64), requestId: `req_${"a".repeat(64)}` };
  const long = { ...run, ...errors, usage: LONG_USAGE, windows: LONG_WINDOWS };
  const crowded = recordOf(long, { ...inputs, failureClass: "auth" });
  for (const field of ["models", "usage", "windows"]) assert.equal(field in crowded, false, field);
  assert.deepEqual([crowded.subagents, crowded.workflows], [starts, starts]);
});

test("lane record: past 1,024 characters models go first, then usage, and the record fits", () => {
  const [usage, windows] = [LONG_USAGE, LONG_WINDOWS];
  const small = successReport(
    { turns: 1, models: LONG_MODELS, usage, windows },
    { laneId: "intake-triage", credential: "AUTOMATIONS_CLAUDE_CODE_OAUTH_TOKEN" },
  ).record;
  assert.equal("models" in small, false);
  assert.deepEqual(small.usage, usage);
  assert.deepEqual(small.windows, windows);
  const starts = { started: MOST, completed: MOST, failed: MOST, stopped: MOST };
  const large = recordOf(
    {
      turns: 999999,
      costUsd: 0.123456789012345,
      models: LONG_MODELS,
      subagents: starts,
      workflows: starts,
      usage,
      windows,
      resetsAt: "2026-01-01T00:00:00Z",
      resetsWindow: "seven_day_sonnet",
      errorType: "e".repeat(40),
      errorCode: "c".repeat(64),
      requestId: `req_${"a".repeat(64)}`,
    },
    {
      laneId: "l".repeat(64),
      failureClass: "rate-limit",
      maxTurns: "999999",
      credential: LONG_CREDENTIAL,
      fallbackReason: "credit-stop",
      handoff: "true",
    },
  );
  assert.ok(JSON.stringify(large).length <= 1024);
  assert.equal("models" in large, false);
  assert.ok(!("usage" in large) || "windows" in large);
  assert.equal(large.credential.secret, LONG_CREDENTIAL);
});
