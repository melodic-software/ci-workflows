"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { failedShellCalls } = require("./classify.cjs");

const shellUse = (id, name = "Bash") => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input: { command: "gh pr diff 7" } }] },
});
const shellResult = (id, isError) => ({
  type: "user",
  message: {
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content: isError ? "Exit code 1" : "ok",
        is_error: isError,
      },
    ],
  },
});
const runResult = (denied = []) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  permission_denials: denied.map((id) => ({ tool_name: "Bash", tool_use_id: id, tool_input: {} })),
});

const calls = (ids, ok = []) =>
  ids.flatMap((id) => [shellUse(id), shellResult(id, !ok.includes(id))]);

test("a run whose allowed Bash calls all failed, at least three of them, counts those calls", () => {
  for (const [label, messages, expected] of [
    ["three failed calls", [...calls(["a", "b", "c"]), runResult()], 3],
    ["four failed beside a denied one", [...calls(["a", "b", "c", "e", "d"]), runResult(["d"])], 4],
    [
      "a successful Read is not a working shell",
      [shellUse("r", "Read"), shellResult("r", false), ...calls(["a", "b", "c"]), runResult()],
      3,
    ],
  ]) {
    assert.equal(failedShellCalls(messages), expected, label);
  }
});

test("the minimum is the caller's: two failed calls qualify at 2, one at 1", () => {
  assert.equal(failedShellCalls([...calls(["a", "b"]), runResult()], 2), 2);
  assert.equal(failedShellCalls([...calls(["a"]), runResult()], 1), 1);
});

const DENIED_TEXTS = [
  "This command requires approval",
  "Permission to use Bash with command curl --version has been denied.",
  "Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools",
];
const textResult = (id, text) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: true }] },
});

test("a denied call left off permission_denials is still not counted, by its CLI denial text", () => {
  for (const text of DENIED_TEXTS) {
    const denials = ["x", "y", "z"].flatMap((id) => [shellUse(id), textResult(id, text)]);
    assert.equal(failedShellCalls([...denials, runResult()]), 0, text);
    assert.equal(failedShellCalls([...denials, ...calls(["a", "b", "c"]), runResult()]), 3, text);
  }
  const arrayed = ["x", "y", "z"].flatMap((id) => [
    shellUse(id),
    textResult(id, [{ type: "text", text: DENIED_TEXTS[0] }]),
  ]);
  assert.equal(failedShellCalls([...arrayed, runResult()]), 0);
  const quoted = ["x", "y", "z"].flatMap((id) => [
    shellUse(id),
    textResult(id, `Exit code 1\n${DENIED_TEXTS[1]}`),
  ]);
  assert.equal(failedShellCalls([...quoted, runResult()]), 3);
});

test("a run with a working, denied-only, too-short, absent or unanswered shell is not shell-failed", () => {
  for (const [label, messages] of [
    ["one success among failures", [...calls(["a", "b", "c", "e"], ["e"]), runResult()]],
    ["one normal non-zero exit", [...calls(["a"]), runResult()]],
    ["two failed calls, below the default 3", [...calls(["a", "b"]), runResult()]],
    [
      "two failed and a denied call, which does not count",
      [...calls(["a", "b", "d"]), runResult(["d"])],
    ],
    ["only denied calls", [...calls(["a", "b", "c"]), runResult(["a", "b", "c"])]],
    ["no Bash calls", [shellUse("r", "Read"), shellResult("r", true), runResult()]],
    ["Bash calls with no result", [shellUse("a"), shellUse("b"), shellUse("c"), runResult()]],
    ["no messages", []],
  ]) {
    assert.equal(failedShellCalls(messages), 0, label);
  }
  assert.equal(failedShellCalls(null), 0, "an unreadable execution file");
});
