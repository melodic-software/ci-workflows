"use strict";

const assert = require("node:assert/strict");
const { spawn: spawnChild, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { fakeChild } = require("./fake-child.cjs");
const {
  CREDENTIAL_VARIABLES,
  FILE_COMMAND_VARIABLES,
  cliArgs,
  legEnv,
  run,
} = require("./lane.cjs");
const {
  CREDIT_STOP,
  FALLBACK_TOKEN,
  HANG_LEG_TIMEOUT_MS,
  KEY,
  KEY_NAME,
  SUCCESS,
  TOKEN,
  fakeCli,
  legFile,
  root,
  runCase,
  runEnv,
} = require("./lane-test-helpers.cjs");

const bwrapWorks =
  spawnSync("bwrap", ["--dev-bind", "/", "/", "--", "true"], {
    stdio: "ignore",
  }).status === 0;

const inCi = Boolean(process.env.CI);
const withBwrap = {
  skip: !bwrapWorks && !inCi && "bwrap cannot run here",
};

test("CI can run bwrap, so it skips no sandbox test", () => {
  assert.ok(
    bwrapWorks || !inCi,
    "run-claude-cli/lane-leg-isolation.test.cjs: bwrap cannot run on this CI runner, and the sandbox tests need it. Fix: in the job that runs this suite, run $/.github/actions/install-subprocess-isolation before it. Not a fix: skipping these tests or unsetting CI.",
  );
});

test("each leg gets the scrub, a bounded watchdog, the flags and the preamble", async () => {
  const { calls } = await runCase({ key: SUCCESS });
  const [call] = calls;
  assert.equal(call.scrub, "1");
  assert.equal(call.watchdog, "1");
  assert.equal(call.wait, "1800000");
  for (const flag of [
    "--restricted",
    "--strict-mcp-config",
    "--permission-prompts",
  ]) {
    assert.ok(call.args.includes(flag), flag);
  }
  assert.equal(call.args.includes("--setting-sources"), false);
  assert.equal(
    call.args[call.args.indexOf("--permission-prompts") + 1],
    "none",
  );
  assert.equal(call.args[call.args.indexOf("--permission-mode") + 1], "auto");
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "Read,Bash");
  assert.equal(
    call.args[call.args.indexOf("--json-schema") + 1],
    '{"type":"object"}',
  );
  assert.deepEqual(call.args.slice(-5), [
    "--disallowedTools",
    "WebFetch",
    "--allowedTools",
    "Read",
    "Bash(git status:*)",
  ]);
  assert.match(call.stdin, /^You run unattended\.\n\nThis .+\n\nFix the/u);
});

test("legEnv removes every inherited credential and sets exactly one", async () => {
  const base = Object.fromEntries(
    CREDENTIAL_VARIABLES.map((n) => [n, "inherited"]),
  );
  const config = { watchdogMaxWaitMs: "60000" };
  const key = legEnv(base, { leg: "api-key", value: KEY }, config);
  const sub = legEnv(base, { leg: "subscription", value: TOKEN }, config);
  assert.deepEqual(
    CREDENTIAL_VARIABLES.filter((n) => n in key),
    ["ANTHROPIC_API_KEY"],
  );
  assert.equal(key.ANTHROPIC_API_KEY, KEY);
  assert.deepEqual(
    CREDENTIAL_VARIABLES.filter((n) => n in sub),
    ["CLAUDE_CODE_OAUTH_TOKEN"],
  );
  assert.equal(sub.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  assert.equal(
    "CLAUDE_CODE_ENTRYPOINT" in key || "CLAUDE_CODE_ENTRYPOINT" in sub,
    false,
  );
  const fallback = legEnv(
    { LANE_FALLBACK_TOKEN: FALLBACK_TOKEN, LANE_SUBSCRIPTION_TOKEN: TOKEN },
    { leg: "fallback", value: FALLBACK_TOKEN },
    config,
  );
  assert.equal(fallback.CLAUDE_CODE_OAUTH_TOKEN, FALLBACK_TOKEN);
  assert.equal("LANE_FALLBACK_TOKEN" in fallback, false);
  assert.equal("LANE_SUBSCRIPTION_TOKEN" in fallback, false);
  assert.equal("ANTHROPIC_API_KEY" in fallback, false);
});

test("legEnv removes every workflow file-command variable", async () => {
  const base = Object.fromEntries(
    FILE_COMMAND_VARIABLES.map((n) => [n, `/runner/${n}`]),
  );
  const env = legEnv(
    base,
    { leg: "api-key", value: KEY },
    {
      watchdogMaxWaitMs: "60000",
    },
  );
  assert.deepEqual(
    FILE_COMMAND_VARIABLES.filter((n) => n in env),
    [],
  );
});

const TRACE_LEG = { leg: "api-key", name: KEY_NAME, value: KEY };

const TRACE_CONFIG = { watchdogMaxWaitMs: "60000", lane: "intake" };

const RUN_42 = {
  GITHUB_RUN_ID: "42",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_JOB: "triage",
};

test("legEnv's TRACEPARENT carries the run attempt's lane-outcome trace id", () => {
  const env = legEnv(RUN_42, TRACE_LEG, TRACE_CONFIG);
  assert.equal(
    env.TRACEPARENT,
    "00-33284f6935ab289df17507682acc6c66-f2dbb4000de882fa-01",
    "trace id: printf lane-outcome:42:1 | sha256sum; parent id: printf run-claude-cli:<trace id>:triage:intake:AUTOMATIONS_CLAUDE_API_KEY | sha256sum",
  );
  const other = legEnv(
    { ...RUN_42, GITHUB_RUN_ID: "501" },
    TRACE_LEG,
    TRACE_CONFIG,
  );
  assert.equal(
    other.TRACEPARENT.split("-")[1],
    "c3f85a11a86f557a30cd8b2237437278",
    "printf lane-outcome:501:1 | sha256sum",
  );
});

test("legEnv replaces an inherited trace context with the run's own", () => {
  const env = legEnv(
    {
      ...RUN_42,
      TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
      TRACESTATE: "vendor=inherited",
    },
    TRACE_LEG,
    TRACE_CONFIG,
  );
  assert.match(env.TRACEPARENT, /^00-33284f6935ab289df17507682acc6c66-/u);
  assert.equal("TRACESTATE" in env, false);
});

test("legEnv sets no TRACEPARENT when the run id or attempt is absent or out of shape", () => {
  for (const run of [
    {},
    { GITHUB_RUN_ID: "42" },
    { GITHUB_RUN_ATTEMPT: "1" },
    { GITHUB_RUN_ID: "not-a-run", GITHUB_RUN_ATTEMPT: "1" },
    { GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "0" },
  ]) {
    const env = legEnv(
      {
        ...run,
        TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
      },
      TRACE_LEG,
      TRACE_CONFIG,
    );
    assert.equal("TRACEPARENT" in env, false, JSON.stringify(run));
  }
});

test("a leg sees no file-command path and what it appends to GITHUB_ENV or GITHUB_PATH is cut off", async () => {
  const dir = path.join(root, "file-commands");
  fs.mkdirSync(dir);
  const envFile = path.join(dir, "env");
  const pathFile = path.join(dir, "path");
  fs.writeFileSync(envFile, "EARLIER=1\n");
  fs.writeFileSync(pathFile, "");
  const { calls } = await runCase({
    key: SUCCESS,
    extraEnv: {
      GITHUB_ENV: envFile,
      GITHUB_PATH: pathFile,
      GITHUB_OUTPUT: path.join(dir, "output"),
      GITHUB_STATE: path.join(dir, "state"),
      GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
      FAKE_APPEND: `${envFile}:${pathFile}`,
    },
  });
  assert.deepEqual(
    calls.map((c) => c.fileCommands),
    [[]],
  );
  assert.equal(fs.readFileSync(envFile, "utf8"), "EARLIER=1\n");
  assert.equal(fs.readFileSync(pathFile, "utf8"), "");
});

test("what a leg appends to GITHUB_OUTPUT, GITHUB_STEP_SUMMARY or GITHUB_STATE is cut off", async () => {
  const dir = path.join(root, "step-files");
  fs.mkdirSync(dir);
  const files = {
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
    GITHUB_STATE: path.join(dir, "state"),
  };
  fs.writeFileSync(files.GITHUB_OUTPUT, "cli-version=2.1.302\n");
  fs.writeFileSync(files.GITHUB_STEP_SUMMARY, "### earlier step\n");
  fs.writeFileSync(files.GITHUB_STATE, "");
  await runCase({
    sub: SUCCESS,
    extraEnv: { ...files, FAKE_APPEND: Object.values(files).join(":") },
  });
  assert.equal(
    fs.readFileSync(files.GITHUB_OUTPUT, "utf8"),
    "cli-version=2.1.302\n",
  );
  assert.equal(
    fs.readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
    "### earlier step\n",
  );
  assert.equal(fs.readFileSync(files.GITHUB_STATE, "utf8"), "");
});

const asNonRoot = { skip: process.getuid?.() === 0 && "runs as root" };

function writableTree(dir) {
  const file = path.join(dir, "node_modules", "pkg", "cli.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "original\n");
  fs.chmodSync(file, 0o755);
  return file;
}

test(
  "the leg finds the CLI install tree read-only, and its modes come back after",
  asNonRoot,
  async () => {
    let installed;
    let added;
    const { calls } = await runCase({
      sub: SUCCESS,
      prepare: (dir) => {
        installed = writableTree(path.join(dir, "cli"));
        added = path.join(dir, "cli", "node_modules", "pkg", "added.js");
        return { FAKE_WRITE: `${installed}:${added}` };
      },
    });
    assert.deepEqual(
      calls.map((c) => c.writes),
      [["EACCES", "EACCES"]],
    );
    assert.equal(fs.readFileSync(installed, "utf8"), "original\n");
    assert.equal(fs.existsSync(added), false);
    assert.equal(fs.statSync(installed).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.dirname(installed)).mode & 0o200, 0o200);
  },
);

test(
  "_work/_actions beside RUNNER_WORKSPACE is read-only during the leg and writable after",
  asNonRoot,
  async () => {
    let action;
    const { calls } = await runCase({
      key: SUCCESS,
      prepare: (dir) => {
        const work = path.join(dir, "_work");
        fs.mkdirSync(path.join(work, "repo"), { recursive: true });
        action = writableTree(path.join(work, "_actions", "owner", "action"));
        return {
          RUNNER_WORKSPACE: path.join(work, "repo"),
          FAKE_WRITE: action,
        };
      },
    });
    assert.deepEqual(calls[0].writes, ["EACCES"]);
    assert.equal(fs.readFileSync(action, "utf8"), "original\n");
    fs.appendFileSync(action, "after\n");
  },
);

function recordingSpawn(spawned) {
  return (command, args) => {
    spawned.push([command, args]);
    return fakeChild({
      stdout: SUCCESS.map((m) => JSON.stringify(m)).join("\n"),
    });
  };
}

test("with the install and action trees present, the leg runs the CLI under bwrap that binds both read-only after the root", async () => {
  let cli;
  let actions;
  const spawned = [];
  const { config } = await runCase({
    key: CREDIT_STOP,
    prepare: (dir) => {
      cli = path.join(dir, "cli");
      writableTree(cli);
      actions = path.join(dir, "_work", "_actions");
      fs.mkdirSync(actions, { recursive: true });
      fs.mkdirSync(path.join(dir, "_work", "repo"));
      return { RUNNER_WORKSPACE: path.join(dir, "_work", "repo") };
    },
    spawn: recordingSpawn(spawned),
  });
  assert.equal(spawned.length, 1);
  const [command, args] = spawned[0];
  assert.equal(command, "bwrap");
  assert.deepEqual(args.slice(0, args.indexOf("--") + 2), [
    "--die-with-parent",
    "--dev-bind",
    "/",
    "/",
    "--ro-bind",
    cli,
    cli,
    "--ro-bind",
    actions,
    actions,
    "--",
    fakeCli,
  ]);
  assert.deepEqual(args.slice(args.indexOf("--") + 2), cliArgs(config));
});

test("with neither tree present, the leg runs the CLI directly", async () => {
  const spawned = [];
  const { config } = await runCase({
    key: SUCCESS,
    spawn: recordingSpawn(spawned),
  });
  assert.deepEqual(spawned, [[fakeCli, cliArgs(config)]]);
});

test(
  "under bwrap a leg cannot put the write bits back on the install tree",
  withBwrap,
  async () => {
    let installed;
    const { calls } = await runCase({
      key: SUCCESS,
      prepare: (dir) => {
        installed = writableTree(path.join(dir, "cli"));
        return { FAKE_CHMOD: installed, FAKE_WRITE: installed };
      },
      spawn: spawnChild,
    });
    assert.deepEqual(calls[0].chmods, ["EROFS"]);
    assert.notEqual(calls[0].writes[0], "written");
    assert.equal(fs.readFileSync(installed, "utf8"), "original\n");
    assert.equal(fs.statSync(installed).mode & 0o777, 0o755);
  },
);

test(
  "under bwrap a leg cannot put the write bits back on _work/_actions",
  withBwrap,
  async () => {
    let action;
    const { calls } = await runCase({
      key: SUCCESS,
      prepare: (dir) => {
        const work = path.join(dir, "_work");
        fs.mkdirSync(path.join(work, "repo"), { recursive: true });
        action = writableTree(path.join(work, "_actions", "owner", "action"));
        return {
          RUNNER_WORKSPACE: path.join(work, "repo"),
          FAKE_CHMOD: action,
          FAKE_WRITE: action,
        };
      },
      spawn: spawnChild,
    });
    assert.deepEqual(calls[0].chmods, ["EROFS"]);
    assert.notEqual(calls[0].writes[0], "written");
    assert.equal(fs.readFileSync(action, "utf8"), "original\n");
    assert.equal(fs.statSync(action).mode & 0o777, 0o755);
  },
);

test(
  "a CLI under bwrap does not outlive a timed-out leg",
  withBwrap,
  async () => {
    let survived;
    const { outputs } = await runCase({
      key: SUCCESS,
      keySleep: true,
      legTimeoutMs: HANG_LEG_TIMEOUT_MS,
      prepare: (dir) => {
        writableTree(path.join(dir, "cli"));
        survived = path.join(dir, "survived");
        return { FAKE_SURVIVED: survived };
      },
      spawn: spawnChild,
    });
    assert.equal(outputs["lane-class"], "timeout");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
    assert.equal(fs.existsSync(survived), false);
  },
);

test(
  "the install tree is writable again when a leg throws",
  asNonRoot,
  async () => {
    let installed;
    await assert.rejects(
      () =>
        runCase({
          key: SUCCESS,
          prepare: (dir) => {
            installed = writableTree(path.join(dir, "cli"));
            return {};
          },
          spawn: () => {
            throw new Error("spawn failed");
          },
        }),
      /spawn failed/u,
    );
    assert.equal(fs.statSync(installed).mode & 0o777, 0o755);
  },
);

test("a failed mode restore still cuts off what a leg appended to the step files", async () => {
  const chmodSync = fs.chmodSync;
  let cli;
  let output;
  try {
    await assert.rejects(
      () =>
        runCase({
          key: SUCCESS,
          prepare: (dir) => {
            cli = path.join(dir, "cli");
            writableTree(cli);
            output = path.join(dir, "output");
            fs.writeFileSync(output, "cli-version=2.1.302\n");
            return { GITHUB_OUTPUT: output };
          },
          spawn: () => {
            fs.chmodSync(output, 0o644);
            fs.appendFileSync(output, "PLANTED=1\n");
            fs.chmodSync = () => {
              throw Object.assign(new Error("EIO: i/o error, chmod"), {
                code: "EIO",
              });
            };
            return fakeChild({
              stdout: SUCCESS.map((m) => JSON.stringify(m)).join("\n"),
            });
          },
        }),
      /EIO/u,
    );
  } finally {
    fs.chmodSync = chmodSync;
  }
  assert.equal(fs.readFileSync(output, "utf8"), "cli-version=2.1.302\n");
  for (const entry of ["", "node_modules", path.join("node_modules", "pkg")]) {
    fs.chmodSync(path.join(cli, entry), 0o755);
  }
});

test("a same-size rewrite of a step file is put back byte for byte", async () => {
  let output;
  const original = "cli-version=2.1.302\n";
  const forged = "lane-class=credit-s\n";
  assert.equal(forged.length, original.length);
  await runCase({
    key: SUCCESS,
    prepare: (dir) => {
      output = path.join(dir, "output");
      fs.writeFileSync(output, original);
      return { GITHUB_OUTPUT: output };
    },
    spawn: () => {
      fs.chmodSync(output, 0o644);
      fs.writeFileSync(output, forged);
      return fakeChild({
        stdout: SUCCESS.map((m) => JSON.stringify(m)).join("\n"),
      });
    },
  });
  assert.equal(fs.readFileSync(output, "utf8"), original);
});

test(
  "a process the leg leaves behind cannot add a lane-class after the launcher writes its own",
  withBwrap,
  async () => {
    const dir = path.join(root, "run-straggler");
    const env = runEnv(dir, {});
    fs.writeFileSync(env.GITHUB_OUTPUT, "");
    env.FAKE_KEY = legFile(dir, "key.jsonl", SUCCESS);
    env.FAKE_KEY_EXIT = "0";
    env.FAKE_STRAGGLE = env.GITHUB_OUTPUT;
    env.FAKE_STRAGGLE_DONE = path.join(dir, "straggler-done");
    await run(env);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    assert.equal(fs.readFileSync(env.FAKE_STRAGGLE_DONE, "utf8"), "EROFS");
    const lines = fs.readFileSync(env.GITHUB_OUTPUT, "utf8").trim().split("\n");
    assert.deepEqual(
      lines.filter((line) => line.startsWith("lane-class=")),
      ["lane-class="],
    );
    assert.equal(lines.at(-1), "structured-output-file=");
  },
);
