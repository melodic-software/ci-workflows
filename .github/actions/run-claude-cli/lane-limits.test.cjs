"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { readConfig } = require("./lane-config.cjs");
const { limitsNotice, promptText } = require("./lane-stream.cjs");

const root = makeTemporaryDirectory("run-claude-cli-limits-");
const promptFile = path.join(root, "prompt.md");
const schemaFile = path.join(root, "schema.json");
fs.writeFileSync(promptFile, "Fix the failing check.\n");
fs.writeFileSync(schemaFile, JSON.stringify({ type: "object" }));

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

test("readConfig adapts the default preamble for structured-output or no-Bash runs and defaults timeout to 45m", () => {
  const baseEnv = {
    LANE_NAME: "code-review",
    LANE_ROLE: "reviews",
    LANE_SUBSCRIPTION_TOKEN: "tok-123",
    LANE_PERMISSION_MODE: "dontAsk",
    LANE_MAX_TURNS: "35",
    LANE_CLI_VERSION: "2.0.0",
    LANE_CLI_PATH: "/usr/local/bin/claude",
    LANE_PROMPT_FILE: promptFile,
    LANE_WORK_DIR: root,
    LANE_WATCHDOG_MAX_WAIT_MS: "1800000",
    OPTIONS_JSON: "{}",
  };
  const defaultPreamble =
    "You are running unattended in GitHub Actions: no person can answer a question or approve a prompt during this run. Report what you did, and anything left undone, on the issue or pull request you were given. When a step needs a person's decision, say so there and apply the repository's human-gated label instead of guessing.";

  const withSchema = readConfig({
    ...baseEnv,
    LANE_PREAMBLE: defaultPreamble,
    LANE_JSON_SCHEMA_FILE: schemaFile,
  });
  assert.match(withSchema.preamble, /structured output/u);
  assert.doesNotMatch(withSchema.preamble, /human-gated label/u);

  const withoutBash = readConfig({
    ...baseEnv,
    LANE_PREAMBLE: defaultPreamble,
    LANE_DISALLOWED_TOOLS: "Bash\nWrite",
    OPTIONS_JSON: JSON.stringify({}),
  });
  assert.match(withoutBash.preamble, /structured output/u);

  const customPreamble = readConfig({
    ...baseEnv,
    LANE_PREAMBLE: "Custom instructions.",
    LANE_JSON_SCHEMA_FILE: schemaFile,
  });
  assert.equal(customPreamble.preamble, "Custom instructions.");

  const actionYml = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  assert.match(actionYml, /LANE_LEG_TIMEOUT_MINUTES:\s*"45"/u);

  const withDefaultTimeout = readConfig({
    ...baseEnv,
    LANE_LEG_TIMEOUT_MINUTES: "45",
    OPTIONS_JSON: JSON.stringify({ lane: "code-review" }),
  });
  assert.equal(withDefaultTimeout.legTimeoutMs, 45 * 60_000);

  const withOverrideTimeout = readConfig({
    ...baseEnv,
    LANE_LEG_TIMEOUT_MINUTES: "45",
    OPTIONS_JSON: JSON.stringify({ "leg-timeout-minutes": "60" }),
  });
  assert.equal(withOverrideTimeout.legTimeoutMs, 60 * 60_000);
});
