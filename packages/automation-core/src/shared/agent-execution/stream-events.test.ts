import assert from "node:assert/strict";
import test from "node:test";

import { SAFE_BASE_ENV_KEYS, STRIPPED_PROVIDER_ENV_KEYS } from "./constants.ts";
import { parseAgentStream } from "./stream-parser.ts";

function eventsFrom(lines: readonly unknown[]) {
  const stdout = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  return parseAgentStream(stdout).canonicalEvents.map(({ timestamp, ...event }) => {
    assert.ok(timestamp);
    return event;
  });
}

const CLAUDE_EVENT = { schemaVersion: 1, harness: "claude-code" };
const USAGE = {
  inputTokens: 3,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

test("Claude transcript events preserve sequence, log text, tool calls and result usage", () => {
  assert.deepEqual(
    eventsFrom([
      { type: "system", model: "c" },
      "plain text",
      "[1]",
      {
        type: "assistant",
        message: {
          model: "c",
          content: [
            { type: "text", text: "a" },
            { type: "tool_use", name: "Read", id: "t" },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "r",
        total_cost_usd: 1,
        usage: { input_tokens: 3, output_tokens: 2 },
      },
    ]),
    [
      { ...CLAUDE_EVENT, sequence: 0, kind: "session.start", role: "system", model: "c" },
      { ...CLAUDE_EVENT, sequence: 1, kind: "log", text: "plain text" },
      { ...CLAUDE_EVENT, sequence: 2, kind: "log", text: "[1]" },
      {
        ...CLAUDE_EVENT,
        sequence: 3,
        kind: "turn.assistant",
        role: "assistant",
        turn: 1,
        model: "c",
        text: "a",
      },
      {
        ...CLAUDE_EVENT,
        sequence: 4,
        kind: "tool.call",
        role: "assistant",
        turn: 1,
        toolName: "Read",
        toolUseId: "t",
      },
      {
        ...CLAUDE_EVENT,
        sequence: 5,
        kind: "session.result",
        usage: USAGE,
        costUsd: 1,
        durationMs: null,
        text: "r",
      },
    ],
  );
});

test("Claude content that is no block, and an unknown event type, add no event", () => {
  const events = eventsFrom([
    { type: 5 },
    { type: "stream_event" },
    { type: "assistant" },
    { type: "assistant", message: { content: "text" } },
    {
      type: "assistant",
      message: { content: [null, "text", [], { type: 5 }, { type: "text", text: "a" }] },
    },
    { type: "user", message: { content: [null, "text"] } },
  ]);
  assert.deepEqual(events, [
    { ...CLAUDE_EVENT, sequence: 0, kind: "turn.assistant", role: "assistant", turn: 3, text: "a" },
  ]);
});

test("a rate limit event without a reset time keeps the earlier one", () => {
  const earlier = { type: "rate_limit_event", rate_limit_info: { resetsAt: 1765656000 } };
  const later = { type: "rate_limit_event", rate_limit_info: { status: "warning" } };
  const stdout = [earlier, later].map((line) => JSON.stringify(line)).join("\n");
  assert.equal(parseAgentStream(stdout).resetsAt, "2025-12-13T20:00:00.000Z");
});

test("a refusal without a reset time never takes over the time of another limit", () => {
  const stdout = [
    { rateLimitType: "five_hour", status: "allowed", resetsAt: 1765656000 },
    { rateLimitType: "seven_day", status: "rejected" },
  ]
    .map((info) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info }))
    .join("\n");
  assert.equal(parseAgentStream(stdout).resetsAt, null);
});

test("the harness environment allowlist holds no provider credential key", () => {
  assert.deepEqual(
    SAFE_BASE_ENV_KEYS.filter((key) => STRIPPED_PROVIDER_ENV_KEYS.includes(key)),
    [],
  );
});
