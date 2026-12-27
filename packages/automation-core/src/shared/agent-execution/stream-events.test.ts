import assert from "node:assert/strict";
import test from "node:test";

import { SAFE_BASE_ENV_KEYS, STRIPPED_PROVIDER_ENV_KEYS } from "./constants.ts";
import { parseAgentStream } from "./stream-parser.ts";

function eventLines(lines: readonly unknown[]): string[] {
  const stdout = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n");
  return parseAgentStream(stdout).canonicalEvents.map((event) =>
    JSON.stringify(event).replace(/"timestamp":"[^"]+"/u, '"timestamp":"T"'),
  );
}

const TAIL = '"schemaVersion":1,"timestamp":"T"}';

test("Claude content that is no block, and an unknown event type, add no event", () => {
  const events = eventLines([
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
    `{"sequence":0,"harness":"claude-code","kind":"turn.assistant","role":"assistant","turn":3,"text":"a",${TAIL}`,
  ]);
});

test("a rate limit event without a reset time keeps the earlier one", () => {
  const earlier = { type: "rate_limit_event", rate_limit_info: { resetsAt: 1765656000 } };
  const later = { type: "rate_limit_event", rate_limit_info: { status: "warning" } };
  const stdout = [earlier, later].map((line) => JSON.stringify(line)).join("\n");
  assert.equal(parseAgentStream(stdout).resetsAt, "2025-12-13T20:00:00.000Z");
});

test("the harness environment allowlist holds no provider credential key", () => {
  assert.deepEqual(
    SAFE_BASE_ENV_KEYS.filter((key) => STRIPPED_PROVIDER_ENV_KEYS.includes(key)),
    [],
  );
});
