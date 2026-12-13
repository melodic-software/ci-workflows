"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { limitsNotice, promptText } = require("./lane-stream.cjs");

const root = makeTemporaryDirectory("run-claude-cli-limits-");
const promptFile = path.join(root, "prompt.md");
fs.writeFileSync(promptFile, "Fix the failing check.\n");

test("the preamble is followed by the leg's turn cap and timeout", () => {
  assert.equal(
    promptText({
      preamble: "You run unattended.",
      promptFile,
      maxTurns: "8",
      legTimeoutMs: 1_800_000,
    }),
    "You run unattended.\n\nThis run is stopped at 8 turns or 30 minutes, whichever comes first. Use what the task needs within that; if it cannot all fit, leave the finished part coherent and say what remains.\n\nFix the failing check.\n",
  );
});

test("a leg with no timeout states its turn cap alone", () => {
  assert.match(
    promptText({
      preamble: "You run unattended.",
      promptFile,
      maxTurns: "8",
      legTimeoutMs: 0,
    }),
    /^You run unattended\.\n\nThis run is stopped at 8 turns\. [^\n]+\n\nFix the failing check\.\n$/u,
  );
});

test("an empty preamble sends the prompt alone, with no limits line", () => {
  assert.equal(
    promptText({
      preamble: "",
      promptFile,
      maxTurns: "8",
      legTimeoutMs: 60_000,
    }),
    "Fix the failing check.\n",
  );
});

test("limitsNotice names each limit set and nothing when none is", () => {
  assert.equal(limitsNotice({ maxTurns: "", legTimeoutMs: 0 }), "");
  assert.match(
    limitsNotice({ maxTurns: "1", legTimeoutMs: 60_000 }),
    /^This run is stopped at 1 turn or 1 minute, whichever comes first\./u,
  );
  assert.match(
    limitsNotice({ maxTurns: "", legTimeoutMs: 1500 }),
    /^This run is stopped at 2 seconds\./u,
  );
});
