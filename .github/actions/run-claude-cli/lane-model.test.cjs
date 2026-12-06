"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { cliArgs, readConfig } = require("./lane.cjs");

function makeConfigEnv(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-claude-cli-model-"));
  const prompt = path.join(dir, "prompt.md");
  fs.writeFileSync(prompt, "Review this change.\n", "utf8");
  return {
    dir,
    env: {
      LANE_NAME: "code-review",
      LANE_ROLE: "reviews",
      LANE_PROMPT_FILE: prompt,
      LANE_API_KEY: "sk-ant-test-model-omission-0000",
      LANE_SUBSCRIPTION_TOKEN: "",
      LANE_MODEL: "sonnet",
      LANE_EFFORT: "medium",
      LANE_MAX_TURNS: "10",
      LANE_PERMISSION_MODE: "dontAsk",
      LANE_SANDBOX: "true",
      LANE_WATCHDOG_MAX_WAIT_MS: "1800000",
      LANE_CLI_VERSION: "2.1.302",
      LANE_CLI_PATH: "/usr/local/bin/claude",
      LANE_WORK_DIR: dir,
      GITHUB_WORKSPACE: dir,
      ...overrides,
    },
  };
}

test("empty or omitted LANE_MODEL leaves --model out while non-empty valid and invalid values remain enforced", () => {
  for (const omitted of ["", "   ", undefined]) {
    const { dir, env } = makeConfigEnv({ LANE_MODEL: omitted });
    try {
      const config = readConfig(env);
      assert.equal(config.model, "");
      assert.equal(cliArgs(config).includes("--model"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const valid = makeConfigEnv({ LANE_MODEL: "best" });
  try {
    const config = readConfig(valid.env);
    assert.equal(config.model, "best");
    const args = cliArgs(config);
    assert.equal(args[args.indexOf("--model") + 1], "best");
  } finally {
    fs.rmSync(valid.dir, { recursive: true, force: true });
  }

  const invalid = makeConfigEnv({ LANE_MODEL: "a b" });
  try {
    assert.throws(() => readConfig(invalid.env), /model/u);
  } finally {
    fs.rmSync(invalid.dir, { recursive: true, force: true });
  }

  const actionYml = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  assert.match(
    actionYml,
    /^\s*model:\n\s*description:[^\n]*\n\s*required:\s*false\n\s*default:\s*""/mu,
    "run-claude-cli/action.yml must allow omitted model with default empty string",
  );
});
