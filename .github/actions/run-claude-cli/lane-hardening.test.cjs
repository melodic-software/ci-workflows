"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { LaneError, readConfig, verifyIsolation } = require("./lane.cjs");

const root = makeTemporaryDirectory("run-claude-cli-hardening-");
const cli = path.join(root, "claude");
fs.writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
const prompt = path.join(root, "prompt.md");
fs.writeFileSync(prompt, "Do the task.\n");

function blockedEnv(overrides) {
  return {
    LANE_NAME: "intake",
    LANE_ROLE: "automations",
    LANE_PROMPT_FILE: prompt,
    LANE_API_KEY: "key-value-for-tests-1234",
    LANE_SUBSCRIPTION_TOKEN: "",
    LANE_MODEL: "sonnet",
    LANE_EFFORT: "medium",
    LANE_MAX_TURNS: "10",
    LANE_PERMISSION_MODE: "dontAsk",
    LANE_WATCHDOG_MAX_WAIT_MS: "1800000",
    LANE_CLI_VERSION: "2.1.302",
    LANE_CLI_PATH: cli,
    LANE_WORK_DIR: root,
    LANE_BLOCK_OUTSIDE_READS: "true",
    ...overrides,
  };
}

test("block-outside-reads with the sandbox on needs RUNNER_TEMP under a read-blocked root", () => {
  for (const runnerTemp of ["/home/runner/work/_temp", "/srv/runner/_temp"]) {
    assert.equal(
      readConfig(blockedEnv({ RUNNER_TEMP: runnerTemp })).blockOutsideReads,
      true,
      runnerTemp,
    );
  }
  assert.equal(
    readConfig(
      blockedEnv({ RUNNER_TEMP: "/opt/agent/_temp", HOME: "/opt/agent" }),
    ).blockOutsideReads,
    true,
    "a RUNNER_TEMP under the home directory is blocked too",
  );
  assert.throws(
    () =>
      readConfig(
        blockedEnv({ RUNNER_TEMP: "/opt/runner/_temp", HOME: "/home/runner" }),
      ),
    (error) =>
      error instanceof LaneError &&
      /needs RUNNER_TEMP under the home directory or \/Users, \/home/u.test(
        error.message,
      ),
  );
  assert.throws(
    () => readConfig(blockedEnv({ RUNNER_TEMP: "/homework/_temp" })),
    LaneError,
    "a sibling path that only shares the prefix is not under /home",
  );
  assert.equal(
    readConfig(
      blockedEnv({ RUNNER_TEMP: "/opt/runner/_temp", LANE_SANDBOX: "false" }),
    ).blockOutsideReads,
    true,
    "with the sandbox off the block covers only the file tools",
  );
});

test("verifyIsolation probes bubblewrap for the subprocess scrub even with the sandbox off", () => {
  const file = path.join(root, "managed-settings.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      apiKeyHelper: "",
      allowManagedHooksOnly: true,
      env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      permissions: { disableBypassPermissionsMode: "disable" },
    }),
  );
  const missing = Object.assign(new Error("spawnSync bwrap ENOENT"), {
    code: "ENOENT",
  });
  const answer = (bwrap) => (command) => {
    if (command === "sudo") return { status: 1 };
    if (command === "bwrap") return bwrap;
    return { status: 0 };
  };
  const options = {
    managedSettings: file,
    env: { LANE_SANDBOX: "false" },
    dockerSocket: path.join(root, "absent.sock"),
    stat: () => ({ uid: 0, mode: 0o100644 }),
  };
  assert.throws(
    () =>
      verifyIsolation({
        ...options,
        spawn: answer({ status: null, error: missing }),
      }),
    /bubblewrap is missing/u,
  );
  assert.throws(
    () => verifyIsolation({ ...options, spawn: answer({ status: 1 }) }),
    /cannot create a PID namespace/u,
  );
  assert.doesNotThrow(() =>
    verifyIsolation({ ...options, spawn: answer({ status: 0 }) }),
  );
});
