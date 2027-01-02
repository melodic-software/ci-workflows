"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { classifyExecutionFile, creditStopResetsAt, isCreditStop } = require("./classify.cjs");
const {
  CANARY,
  DIAGNOSTIC,
  errorMessage,
  executionFile,
  temporaryDirectory,
  writeExecution,
} = require("./classify-fixtures.cjs");

function resultMessage(apiErrorStatus, extra = {}) {
  return [
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      duration_ms: 1856,
      total_cost_usd: 0,
      result: `model-authored free text ${CANARY}`,
      api_error_status: apiErrorStatus,
      ...extra,
    },
  ];
}

function apiErrorBody(errorType) {
  return (
    `APIError: {"type":"error","error":{"type":"${errorType}",` +
    `"message":"${CANARY}"}}\n    at request (/x/y.js:1:1)`
  );
}

function run(contents) {
  return classifyExecutionFile(writeExecution(contents));
}

function assertClass(label, expectedClass, contents) {
  const { reviewDetail, failureClass } = run(contents);
  assert.equal(failureClass, expectedClass, `${label}: class (detail: ${reviewDetail})`);
  assert.ok(
    !`${reviewDetail}${failureClass}`.includes(CANARY),
    `${label}: free-text field reached an output surface`,
  );
}

test("the structured Anthropic-API status decides the class", () => {
  assertClass("401", "auth", resultMessage(401));
  assertClass("402", "auth", resultMessage(402));
  assertClass("403", "auth", resultMessage(403));
  assertClass("429", "rate-limit", resultMessage(429));
  assertClass("500", "overloaded", resultMessage(500));
  assertClass("529", "overloaded", resultMessage(529));
});

test("a status outside the mapped set is still a status decision", () => {
  assertClass(
    "unmapped status",
    "other",
    resultMessage(413, { errors: [apiErrorBody("rate_limit_error")] }),
  );
});

test("a status present but null is treated as absent, so the substring pass runs", () => {
  assertClass(
    "null status with auth text",
    "auth",
    resultMessage(null, { errors: [DIAGNOSTIC, apiErrorBody("authentication_error")] }),
  );
});

function assertTypeClass(errorType, expectedClass) {
  assertClass(errorType, expectedClass, errorMessage([DIAGNOSTIC, apiErrorBody(errorType)]));
}

test("the error-variant substring pass, one case per allowlisted token", () => {
  for (const [errorType, expectedClass] of [
    ["authentication_error", "auth"],
    ["billing_error", "auth"],
    ["permission_error", "auth"],
    ["rate_limit_error", "rate-limit"],
    ["overloaded_error", "overloaded"],
    ["timeout_error", "overloaded"],
    ["api_error", "overloaded"],
  ]) {
    assertTypeClass(errorType, expectedClass);
  }
});

test("the client-error types stay `other` on the substring path", () => {
  assertTypeClass("invalid_request_error", "other");
  assertTypeClass("not_found_error", "other");
});

test("the synthetic diagnostic line alone must not match any token", () => {
  assertClass("diagnostic only", "other", errorMessage([DIAGNOSTIC]));
});

test("the observed incident payload with nothing to classify", () => {
  assertClass("unclassifiable", "other", [
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      duration_ms: 1856,
      total_cost_usd: 0,
    },
  ]);
});

test("the class token joins the safe projection alongside the numeric status", () => {
  const { reviewDetail } = run(resultMessage(401));
  const projection = JSON.parse(reviewDetail);
  assert.equal(projection.class, "auth");
  assert.equal(projection.api_error_status, 401);
  assert.ok(
    !("result" in projection) && !("errors" in projection),
    `projection leaked a free-text field (${reviewDetail})`,
  );
});

test("a run that used every turn classifies as max-turns", () => {
  assertClass("error_max_turns", "max-turns", [
    {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      num_turns: 76,
      duration_ms: 600000,
      total_cost_usd: 1.5,
      errors: [DIAGNOSTIC],
    },
  ]);
});

test("a success result is not a turn stop, however many turns it reports", () => {
  writeExecution([
    { type: "result", subtype: "success", is_error: false, num_turns: 16, duration_ms: 65265 },
  ]);
  assert.equal(classifyExecutionFile(executionFile).failureClass, "other");
  assertClass("429 after many turns", "rate-limit", resultMessage(429, { num_turns: 16 }));
});

test("a step that ran its whole budget classifies as timeout, file or not", () => {
  const missing = classifyExecutionFile(path.join(temporaryDirectory, "never-written.json"), {
    timedOut: true,
  });
  assert.equal(missing.failureClass, "timeout");
  assert.equal(missing.reviewDetail, "(no execution file was produced)");

  const projected = classifyExecutionFile(writeExecution(resultMessage(429)), { timedOut: true });
  assert.equal(projected.failureClass, "timeout");
  assert.equal(JSON.parse(projected.reviewDetail).class, "timeout");
});

test("an unparsable execution file degrades to `other` and says so", () => {
  fs.writeFileSync(executionFile, "[]");
  let result = classifyExecutionFile(executionFile);
  assert.equal(result.failureClass, "other");
  assert.equal(result.reviewDetail, "(execution file present but unparsable)");

  fs.writeFileSync(executionFile, "");
  result = classifyExecutionFile(executionFile);
  assert.equal(result.failureClass, "other");
  assert.equal(result.reviewDetail, "(execution file present but unparsable)");
});

test("no execution file, no timeout and no install failure classifies as no-execution", () => {
  fs.rmSync(executionFile, { force: true });
  let result = classifyExecutionFile(executionFile);
  assert.equal(result.failureClass, "no-execution");
  assert.equal(result.reviewDetail, "(no execution file was produced)");

  result = classifyExecutionFile("", { timedOut: false, installFailed: false });
  assert.equal(result.failureClass, "no-execution");
  assert.equal(result.reviewDetail, "(no execution file was produced)");
});

test("a failed Bun install with no execution file classifies as install-failed", () => {
  fs.rmSync(executionFile, { force: true });
  const result = classifyExecutionFile(executionFile, { installFailed: true });
  assert.equal(result.failureClass, "install-failed");
  assert.equal(result.reviewDetail, "(no execution file was produced)");

  assert.equal(
    classifyExecutionFile("", { installFailed: true, timedOut: true }).failureClass,
    "timeout",
  );

  assert.equal(
    classifyExecutionFile(writeExecution(resultMessage(429)), { installFailed: true }).failureClass,
    "rate-limit",
  );
});

test("error_type carries the matched allowlist token on the substring path only", () => {
  const substring = run(errorMessage([DIAGNOSTIC, apiErrorBody("billing_error")]));
  const substringProjection = JSON.parse(substring.reviewDetail);
  assert.equal(substring.failureClass, "auth");
  assert.equal(substringProjection.error_type, "billing_error");

  const status = run(resultMessage(401));
  const statusProjection = JSON.parse(status.reviewDetail);
  assert.equal(status.failureClass, "auth");
  assert.equal(statusProjection.error_type, null);

  const unmatched = run(errorMessage([DIAGNOSTIC]));
  const unmatchedProjection = JSON.parse(unmatched.reviewDetail);
  assert.equal(unmatched.failureClass, "other");
  assert.equal(unmatchedProjection.error_type, null);
});

const TIER_CAP_TEXT =
  'API Error: 429 {"type":"error","error":{"type":"rate_limit_error",' +
  '"message":"You have reached your API usage limits: your organization has ' +
  "crossed its monthly API usage threshold, set based on your organization's " +
  'API tier. You will regain access on 2026-09-01 at 00:00 UTC.",' +
  '"details":{"error_code":"enforced_spend_limit_reached"}}}';

function stopMessages({
  status = 400,
  error = "invalid_request",
  text = "Credit balance is too low",
  outputTokens = 0,
  toolUse = false,
  extraAssistant = null,
} = {}) {
  const content = [{ type: "text", text }];
  if (toolUse) content.push({ type: "tool_use", id: "t1", name: "Bash" });
  const assistants = [{ type: "assistant", error, message: { content } }];
  if (extraAssistant) assistants.push(extraAssistant);
  return [
    { type: "system", subtype: "init" },
    ...assistants,
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 0,
      result: text,
      api_error_status: status,
      usage: { input_tokens: 0, output_tokens: outputTokens },
    },
  ];
}

function classifyStop(messages, options) {
  return classifyExecutionFile(writeExecution(messages), options).failureClass;
}

test("credit-stop: an exhausted Console credit balance (400) with opt-in", () => {
  assert.equal(
    classifyStop(stopMessages(), { detectCreditStop: true, exitCode: 1 }),
    "credit-stop",
  );
});

const OBSERVED_SPEND_LIMIT_TEXT =
  "API Error: 400 You have reached your specified workspace API usage limits. " +
  "You will regain access on 2026-11-01 at 00:00 UTC.";
const OBSERVED_SPEND_LIMIT = [
  {
    type: "assistant",
    error: "unknown",
    is_api_error_message: true,
    api_error_status: 400,
    message: {
      model: "<synthetic>",
      content: [{ type: "text", text: OBSERVED_SPEND_LIMIT_TEXT }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  },
  {
    type: "result",
    subtype: "success",
    is_error: true,
    num_turns: 1,
    total_cost_usd: 0,
    api_error_status: 400,
    terminal_reason: "api_error",
    result: OBSERVED_SPEND_LIMIT_TEXT,
    usage: { input_tokens: 0, output_tokens: 0 },
  },
];

test("credit-stop: the observed workspace spend-limit result (CLI 2.1.302)", () => {
  const options = { detectCreditStop: true, exitCode: 1 };
  assert.equal(classifyStop(OBSERVED_SPEND_LIMIT, options), "credit-stop");
  assert.equal(creditStopResetsAt(OBSERVED_SPEND_LIMIT), "2026-11-01T00:00:00Z");
});

test("auth: the observed rejected-key result (CLI 2.1.302) is never credit-stop", () => {
  const text = "Invalid API key · Fix external API key";
  const rejected = [
    {
      type: "assistant",
      error: "authentication_failed",
      is_api_error_message: true,
      api_error_status: 401,
      message: {
        model: "<synthetic>",
        content: [{ type: "text", text }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: true,
      num_turns: 1,
      total_cost_usd: 0,
      api_error_status: 401,
      terminal_reason: "api_error",
      result: text,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  ];
  assert.equal(classifyStop(rejected, { detectCreditStop: true, exitCode: 1 }), "auth");
});

test("credit-stop: callers that do not opt in keep the existing class", () => {
  assert.equal(classifyStop(stopMessages(), {}), "other");
  assert.equal(classifyStop(stopMessages({ status: 402, error: "billing_error" }), {}), "auth");
  assert.equal(
    classifyStop(stopMessages({ status: 429, error: "rate_limit", text: TIER_CAP_TEXT }), {}),
    "rate-limit",
  );
});

test("credit-stop: self-set spend limit, tier spend cap and 402 billing", () => {
  const options = { detectCreditStop: true, exitCode: 1 };
  assert.equal(
    classifyStop(
      stopMessages({
        text: "You have reached your specified workspace API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.",
      }),
      options,
    ),
    "credit-stop",
  );
  assert.equal(
    classifyStop(stopMessages({ status: 429, error: "rate_limit", text: TIER_CAP_TEXT }), options),
    "credit-stop",
  );
  assert.equal(
    classifyStop(stopMessages({ status: null, error: "billing_error" }), options),
    "credit-stop",
  );
});

test("credit-stop: the tier spend cap's documented regain time is its reset", () => {
  assert.equal(
    creditStopResetsAt(stopMessages({ status: 429, error: "rate_limit", text: TIER_CAP_TEXT })),
    "2026-09-01T00:00:00Z",
  );
  assert.equal(creditStopResetsAt(stopMessages()), null);
});

test("credit-stop: never on a throttle 429, an auth failure or exit 0", () => {
  assert.equal(
    isCreditStop(
      stopMessages({
        status: 429,
        error: "rate_limit",
        text: "API Error: 429 Number of request tokens has exceeded your per-minute rate limit",
      }),
      { exitCode: 1 },
    ),
    false,
  );
  assert.equal(
    isCreditStop(stopMessages({ status: 401, error: "authentication_failed" }), { exitCode: 1 }),
    false,
  );
  assert.equal(isCreditStop(stopMessages(), { exitCode: 0 }), false);
});

test("credit-stop: never when the model could have written the text", () => {
  const options = { exitCode: 1 };
  assert.equal(isCreditStop(stopMessages({ toolUse: true }), options), false);
  assert.equal(isCreditStop(stopMessages({ outputTokens: 12 }), options), false);
  assert.equal(
    isCreditStop(
      stopMessages({
        extraAssistant: {
          type: "assistant",
          message: { content: [{ type: "text", text: "Credit balance is too low" }] },
        },
      }),
      options,
    ),
    false,
  );
});

test("credit-stop: a 403 is never a credit stop, whatever its text", () => {
  for (const error of ["billing_error", "invalid_request"]) {
    const messages = stopMessages({ status: 403, error, text: "Your credit balance is too low" });
    assert.equal(isCreditStop(messages, { exitCode: 1 }), false, error);
    assert.equal(classifyStop(messages, { detectCreditStop: true, exitCode: 1 }), "auth", error);
  }
});
