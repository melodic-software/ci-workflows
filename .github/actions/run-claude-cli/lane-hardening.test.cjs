"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const {
  LaneError,
  legEnv,
  readConfig,
  readOnlyPaths,
  verifyIsolation,
} = require("./lane.cjs");
const { cliArgs, legCommand } = require("./lane-stream.cjs");
const { RUNNER_ROOT_SECRET_ENTRIES } = require("./runner-root.cjs");
const { READ_BLOCKED_ROOTS } = require("./lane-config.cjs");
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const HOSTED_HOME = "/home/runner"; // machine-path:allow https://docs.github.com/en/actions/reference/workflows-and-actions/variables
const HOSTED_RUNNER_TEMP = `${HOSTED_HOME}/work/_temp`;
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
  for (const runnerTemp of [HOSTED_RUNNER_TEMP, "/srv/runner/_temp"]) {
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
        blockedEnv({ RUNNER_TEMP: "/opt/runner/_temp", HOME: HOSTED_HOME }),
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
  assert.throws(
    () => readConfig(blockedEnv({ RUNNER_TEMP: "", GITHUB_ACTIONS: "true" })),
    LaneError,
    "an empty RUNNER_TEMP in Actions is refused",
  );
  assert.equal(
    readConfig(blockedEnv({ RUNNER_TEMP: "" })).blockOutsideReads,
    true,
    "outside Actions an empty RUNNER_TEMP is not checked",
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

test("a blocked leg gets the check tool directory as an --add-dir working directory bound read-only, and keeps the PATH that reaches its tools", () => {
  const workspace = path.join(root, "tool-workspace");
  const toolBin = path.join(workspace, ".automation-check-tools", "bin");
  fs.mkdirSync(toolBin, { recursive: true });
  fs.writeFileSync(path.join(toolBin, "shfmt"), "#!/bin/sh\necho v3.14.1\n", {
    mode: 0o755,
  });
  const stub = path.join(root, "claude-runs-shfmt");
  fs.writeFileSync(stub, "#!/bin/sh\nexec shfmt --version\n", { mode: 0o755 });
  const config = readConfig(
    blockedEnv({
      GITHUB_WORKSPACE: workspace,
      LANE_ADD_DIRS: ".automation-check-tools",
      LANE_READ_ONLY_PATHS: path.join(workspace, ".automation-check-tools"),
      LANE_CLI_PATH: stub,
      RUNNER_TEMP: HOSTED_RUNNER_TEMP,
    }),
  );
  const toolsDir = path.join(
    fs.realpathSync(workspace),
    ".automation-check-tools",
  );
  assert.deepEqual(config.addDirs, [toolsDir]);
  const [, boundArgs] = legCommand(config, readOnlyPaths(config, {}));
  const bound = boundArgs.indexOf("--ro-bind");
  assert.deepEqual(boundArgs.slice(bound, bound + 3), [
    "--ro-bind",
    path.join(workspace, ".automation-check-tools"),
    path.join(workspace, ".automation-check-tools"),
  ]);
  const [command, args] = legCommand(config, []);
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.equal(args[args.indexOf("--add-dir") + 1], toolsDir);
  const env = legEnv(
    { PATH: `${toolBin}:/usr/bin:/bin` },
    { leg: "api-key", value: "key-value-for-tests-1234", name: "primary" },
    config,
  );
  const run = spawnSync(command, args, { encoding: "utf8", env });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "v3.14.1");
});

test("run-claude-cli and the claude-code driver check RUNNER_TEMP against the same read-blocked roots", async () => {
  const driver = await import(
    pathToFileURL(
      path.join(
        __dirname,
        "..",
        "..",
        "..",
        "packages",
        "automation-core",
        "src",
        "shared",
        "agent-execution",
        "harnesses",
        "claude-code",
        "driver.ts",
      ),
    ).href
  );
  assert.deepEqual([...driver.READ_BLOCKED_ROOTS], [...READ_BLOCKED_ROOTS]);
});

test("run-claude-cli passes its read-only-paths input to the lane", () => {
  const action = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"),
  );
  assert.equal(action.inputs["read-only-paths"].default, "");
  const lane = action.runs.steps.find((s) =>
    String(s.run ?? "").includes('lane.cjs" run'),
  );
  assert.equal(
    lane.env.LANE_READ_ONLY_PATHS,
    "$" + "{{ inputs.read-only-paths }}",
  );
});

test("a read-only path the caller asked for must exist", () => {
  const missing = path.join(root, "no-such-tools");
  const config = readConfig(blockedEnv({ LANE_READ_ONLY_PATHS: missing }));
  assert.throws(
    () => readOnlyPaths(config, {}),
    (error) =>
      error instanceof LaneError &&
      error.message.includes(
        `read-only-paths entries do not exist: ${missing}`,
      ),
  );
});

test("in Actions the lane denies the runner root's registration entries to sandboxed commands and the Read tool", () => {
  const settingsOf = (config) =>
    JSON.parse(cliArgs(config)[cliArgs(config).indexOf("--settings") + 1]);
  const expected = RUNNER_ROOT_SECRET_ENTRIES.map((entry) =>
    path.join("/opt/runner", entry),
  );
  for (const block of ["true", "false"]) {
    const config = readConfig(
      blockedEnv({
        GITHUB_ACTIONS: "true",
        RUNNER_TEMP: HOSTED_RUNNER_TEMP,
        LANE_BLOCK_OUTSIDE_READS: block,
      }),
      { findRunnerRoot: () => "/opt/runner" },
    );
    const settings = settingsOf(config);
    assert.deepEqual(settings.sandbox.filesystem.denyRead, expected, block);
    assert.deepEqual(
      settings.permissions.deny,
      [
        ...expected.map((file) => `Read(/${file})`),
        "Read(//opt/runner/_diag/**)",
      ],
      block,
    );
  }
  assert.deepEqual(
    readConfig(blockedEnv({ RUNNER_TEMP: HOSTED_RUNNER_TEMP }), {
      findRunnerRoot: () => "/opt/runner",
    }).denyRead,
    [],
  );
});
