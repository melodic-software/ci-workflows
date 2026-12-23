import assert from "node:assert/strict";
import test from "node:test";
import { SAFE_BASE_ENV_KEYS, STRIPPED_PROVIDER_ENV_KEYS } from "./constants.ts";
import { parseAgentStream } from "./stream-parser.ts";

function eventLines(harness: string, lines: readonly unknown[]): string[] {
  const stdout = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  return parseAgentStream(stdout, harness).canonicalEvents.map((event) =>
    JSON.stringify(event).replace(/"timestamp":"[^"]+"/u, '"timestamp":"T"'),
  );
}

const USAGE =
  '"usage":{"inputTokens":3,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0}';
const TAIL = '"schemaVersion":1,"timestamp":"T"}';

test("Gemini events keep their order, sequence and JSON key order", () => {
  assert.deepEqual(
    eventLines("gemini-cli", [
      { type: "init", model: "gemini-pro" },
      "plain text",
      "[1]",
      { type: "message", role: "assistant", content: "hi" },
      { type: "tool_use", tool_name: "read", tool_id: "t1" },
      { type: "tool_result", tool_id: "t1" },
      {
        type: "result",
        stats: { input_tokens: 3, output_tokens: 2.9, duration_ms: 12.7 },
      },
      { type: "error" },
    ]),
    [
      `{"sequence":0,"harness":"gemini-cli","kind":"session.start","role":"system","model":"gemini-pro",${TAIL}`,
      `{"sequence":1,"harness":"gemini-cli","kind":"log","text":"plain text",${TAIL}`,
      `{"sequence":2,"harness":"gemini-cli","kind":"log","text":"[1]",${TAIL}`,
      `{"sequence":3,"harness":"gemini-cli","kind":"turn.assistant","role":"assistant","turn":1,"text":"hi",${TAIL}`,
      `{"sequence":4,"harness":"gemini-cli","kind":"tool.call","role":"assistant","toolName":"read","toolUseId":"t1",${TAIL}`,
      `{"sequence":5,"harness":"gemini-cli","kind":"tool.result","role":"tool","toolUseId":"t1",${TAIL}`,
      `{"sequence":6,"harness":"gemini-cli","kind":"session.result",${USAGE},"durationMs":12,${TAIL}`,
      `{"sequence":7,"harness":"gemini-cli","kind":"error","isError":true,"error":{"message":"Gemini error"},${TAIL}`,
    ],
  );
});

test("OpenCode and OpenAI-compatible events keep their JSON key order", () => {
  assert.deepEqual(
    eventLines("opencode", [
      { type: "text", part: { text: "done" } },
      {
        type: "step_finish",
        part: {
          cost_usd: "0.5",
          tokens: { input_tokens: 3, output_tokens: 2 },
        },
      },
    ]),
    [
      `{"sequence":0,"harness":"opencode","kind":"turn.assistant","role":"assistant","text":"done",${TAIL}`,
      `{"sequence":1,"harness":"opencode","kind":"session.result",${USAGE},"costUsd":0.5,${TAIL}`,
    ],
  );
  const completion = {
    model: "m",
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  };
  assert.deepEqual(
    eventLines("openai-compatible-http", [JSON.stringify(completion, null, 2)]),
    [
      `{"sequence":0,"harness":"openai-compatible-http","kind":"turn.assistant","role":"assistant","turn":1,"model":"m","text":"ok",${TAIL}`,
      `{"sequence":1,"harness":"openai-compatible-http","kind":"session.result",${USAGE},"stopReason":"completed",${TAIL}`,
    ],
  );
  assert.deepEqual(eventLines("openai-compatible-http", ["  "]), []);
});

test("Claude and Codex events keep their JSON key order", () => {
  assert.deepEqual(
    eventLines("claude-code", [
      { type: "system", model: "c" },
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
      `{"sequence":0,"harness":"claude-code","kind":"session.start","role":"system","model":"c",${TAIL}`,
      `{"sequence":1,"harness":"claude-code","kind":"turn.assistant","role":"assistant","turn":1,"model":"c","text":"a",${TAIL}`,
      `{"sequence":2,"harness":"claude-code","kind":"tool.call","role":"assistant","turn":1,"toolName":"Read","toolUseId":"t",${TAIL}`,
      `{"sequence":3,"harness":"claude-code","kind":"session.result",${USAGE},"costUsd":1,"durationMs":null,"text":"r",${TAIL}`,
    ],
  );
  assert.deepEqual(
    eventLines("codex-cli", [
      { type: "thread.started" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: "a" } },
      { type: "item.completed", item: { type: "command", output: "o" } },
      { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } },
      { type: "turn.failed", error: { message: "e" } },
    ]),
    [
      `{"sequence":0,"harness":"codex-cli","kind":"session.start","role":"system",${TAIL}`,
      `{"sequence":1,"harness":"codex-cli","kind":"turn.assistant","role":"assistant","turn":1,"text":"a",${TAIL}`,
      `{"sequence":2,"harness":"codex-cli","kind":"tool.result","role":"tool","toolName":"command","text":"o",${TAIL}`,
      `{"sequence":3,"harness":"codex-cli","kind":"session.result",${USAGE},${TAIL}`,
      `{"sequence":4,"harness":"codex-cli","kind":"error","isError":true,"error":{"message":"e"},${TAIL}`,
    ],
  );
});

test("the harness environment allowlist holds no provider credential key", () => {
  assert.deepEqual(
    SAFE_BASE_ENV_KEYS.filter((key) =>
      STRIPPED_PROVIDER_ENV_KEYS.includes(key),
    ),
    [],
  );
});
