import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { findLongestPause } from "./longest-pause.mjs";

const START = Date.parse("2027-01-01T00:00:00Z");
const at = (seconds, ...content) => ({
  timestamp: new Date(START + seconds * 1000).toISOString(),
  message: { content },
});
const call = (id, name, input) => ({ type: "tool_use", id, name, input });
const answer = (id) => ({ type: "tool_result", tool_use_id: id });

function pauseIn(t, events) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "longest-pause-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join("\n"));
  return findLongestPause(file);
}

test("the longest pause names the command that the agent waited for", (t) => {
  const pause = pauseIn(t, [
    at(0, call("a", "Bash", { command: "npm test" }), call("b", "Read", { file_path: "a.js" })),
    at(2, answer("b")),
    { type: "system", message: { content: [] } },
    at(602, answer("a")),
    at(632, { type: "text", text: "done" }),
  ]);
  assert.deepEqual(pause, { seconds: 600, waitedFor: "Bash", command: "npm test" });
});

test("a pause before an answer of the model belongs to the model", (t) => {
  const pause = pauseIn(t, [
    at(0, call("a", "Bash", { command: "true" })),
    at(1, answer("a")),
    at(91, { type: "text", text: "done" }),
  ]);
  assert.deepEqual(pause, { seconds: 90, waitedFor: "model" });
});

test("no transcript and no times give no pause", (t) => {
  assert.equal(findLongestPause(""), undefined);
  assert.equal(pauseIn(t, [{ message: { content: [answer("a")] } }]), undefined);
});
