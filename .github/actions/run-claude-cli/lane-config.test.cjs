"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { fakeChild } = require("./fake-child.cjs");
const {
  LaneError,
  SANDBOX_SETTINGS,
  cliArgs,
  holdsCredential,
  lockTrees,
  readConfig,
  readOnlyPaths,
  resolveCliVersion,
  restoreModes,
} = require("./lane.cjs");
const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const {
  CREDIT_STOP,
  FALLBACK_NAME,
  FALLBACK_TOKEN,
  KEY,
  TOKEN,
  configEnv,
  readAction,
  result,
  root,
  runCase,
} = require("./lane-test-helpers.cjs");

test("stdout is captured in memory and an overflow past the byte cap stops the leg as class other", async () => {
  const seen = [];
  let child;
  const spawn = (_command, _args, options) => {
    seen.push(options);
    child = fakeChild();
    process.nextTick(() => {
      child.lines([{ type: "system" }]);
      child.write("x".repeat(100));
    });
    return child;
  };
  const { records, outputs, calls, config } = await runCase({
    key: CREDIT_STOP,
    spawn,
    maxStdoutBytes: 64,
  });
  assert.equal(calls.length, 0);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].stdio, ["pipe", "pipe", "inherit"]);
  assert.deepEqual(child.signals, ["SIGINT"]);
  assert.equal(outputs["lane-class"], "other");
  assert.equal(records[0].class, "other");
  assert.equal(records[0].next, null);
  assert.equal(
    records[0].message,
    "CLI stdout passed 64 bytes; the leg was stopped",
  );
  assert.equal(fs.statSync(path.join(config.workDir, "leg-1.jsonl")).size, 64);
  assert.equal(
    fs.readFileSync(outputs["execution-file"], "utf8"),
    '[{"type":"system"}]',
  );
});

test("the log has one object for the leg with the documented fields and no credential or model text", async () => {
  const denied = result({
    permission_denials: [
      { tool_name: "Bash", tool_use_id: "a", tool_input: {} },
      { tool_name: "Bash", tool_use_id: "b", tool_input: {} },
      { tool_name: "WebFetch", tool_use_id: "c", tool_input: {} },
    ],
    duration_ms: 1200,
    total_cost_usd: 0.0033,
    modelUsage: {
      "claude-haiku-5-5": { costUSD: 0.0033, inputTokens: 2, outputTokens: 4 },
    },
  });
  const { records } = await runCase({ sub: [denied] });
  const [stopped] = (await runCase({ key: CREDIT_STOP })).records;
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]), [
    "run_id",
    "lane",
    "role",
    "leg",
    "credential",
    "secret",
    "cli_version",
    "model",
    "effort",
    "permission_mode",
    "started_at",
    "ended_at",
    "duration_ms",
    "exit_code",
    "total_cost_usd",
    "models_used",
    "num_turns",
    "is_error",
    "class",
    "api_error_status",
    "error_type",
    "error_code",
    "request_id",
    "message",
    "resets",
    "usage",
    "rate_limits",
    "denials",
    "next",
  ]);
  assert.equal(stopped.message, "Credit balance is too low");
  assert.equal(stopped.exit_code, 1);
  assert.equal(stopped.num_turns, 0);
  assert.equal(records[0].effort, "high");
  assert.equal(records[0].message, null);
  assert.equal(records[0].duration_ms, 1200);
  assert.equal(records[0].total_cost_usd, 0.0033);
  assert.deepEqual(records[0].models_used, {
    "claude-haiku-5-5": { cost_usd: 0.0033, input_tokens: 2, output_tokens: 4 },
  });
  assert.deepEqual(records[0].denials, {
    count: 3,
    tools: ["Bash", "WebFetch"],
  });
  const text = JSON.stringify([...records, stopped]);
  assert.equal(holdsCredential(text, [KEY, TOKEN]), false);
  assert.equal(text.includes("model text"), false);
});

test("holdsCredential finds a secret value or a key-shaped string", async () => {
  assert.equal(holdsCredential(`x ${KEY} y`, [KEY]), true);
  assert.equal(holdsCredential("sk-ant-api03-abcdefghijkl", []), true);
  assert.equal(holdsCredential("FIXCI_CLAUDE_API_KEY", [KEY]), false);
});

test("cli-version latest resolves from npm view; exact versions pass; others fail", async () => {
  assert.equal(
    resolveCliVersion("latest", () => "2.1.302\n"),
    "2.1.302",
  );
  assert.equal(
    resolveCliVersion("", () => "2.1.303"),
    "2.1.303",
  );
  assert.equal(
    resolveCliVersion("2.1.200", () => assert.fail("npm view must not run")),
    "2.1.200",
  );
  assert.throws(
    () => resolveCliVersion("2.1", () => ""),
    (error) =>
      error instanceof LaneError &&
      /exact major\.minor\.patch/u.test(error.message),
  );
  assert.throws(
    () => resolveCliVersion("latest", () => "next"),
    /exact major\.minor\.patch/u,
  );
  assert.throws(
    () => resolveCliVersion("latest", () => ""),
    /exact major\.minor\.patch/u,
  );
});

test("the action's cli-version default resolves the newest release from npm view", async () => {
  const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
  const action = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"),
  );
  const install = action.runs.steps.find((s) => s.id === "install");
  let viewed = 0;
  const version = resolveCliVersion(install.env.LANE_CLI_VERSION_INPUT, () => {
    viewed += 1;
    return "2.1.999\n";
  });
  assert.equal(version, "2.1.999");
  assert.equal(viewed, 1);
});

test("readConfig takes exactly one credential, named after the role, never from input", async () => {
  const key = readConfig(
    configEnv({
      LANE_ROLE: "issue-lane",
      LANE_API_KEY_NAME: "OTHER_SECRET",
    }),
  );
  assert.deepEqual(key.leg, {
    leg: "api-key",
    name: "ISSUE_LANE_CLAUDE_API_KEY",
    value: KEY,
  });
  const sub = readConfig(
    configEnv({
      LANE_ROLE: "issue-lane",
      LANE_API_KEY: "",
      LANE_SUBSCRIPTION_TOKEN: TOKEN,
      LANE_SUBSCRIPTION_TOKEN_NAME: "OTHER_TOKEN",
    }),
  );
  assert.deepEqual(sub.leg, {
    leg: "subscription",
    name: "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN",
    value: TOKEN,
  });
  assert.throws(
    () => readConfig(configEnv({ LANE_SUBSCRIPTION_TOKEN: TOKEN })),
    (error) =>
      error instanceof LaneError &&
      /^2 credentials: set exactly one/u.test(error.message),
  );
  assert.throws(
    () => readConfig(configEnv({ LANE_API_KEY: "" })),
    (error) =>
      error instanceof LaneError &&
      /^no credential: set exactly one/u.test(error.message),
  );
});

test("readConfig takes the fallback token under its fixed name, one credential of three, and a closed fallback-ready", async () => {
  const fallback = readConfig(
    configEnv({
      LANE_ROLE: "issue-lane",
      LANE_API_KEY: "",
      LANE_FALLBACK_TOKEN: FALLBACK_TOKEN,
    }),
  );
  assert.deepEqual(fallback.leg, {
    leg: "fallback",
    name: FALLBACK_NAME,
    value: FALLBACK_TOKEN,
  });
  for (const [overrides, count] of [
    [{ LANE_FALLBACK_TOKEN: FALLBACK_TOKEN }, 2],
    [
      {
        LANE_API_KEY: "",
        LANE_SUBSCRIPTION_TOKEN: TOKEN,
        LANE_FALLBACK_TOKEN: FALLBACK_TOKEN,
      },
      2,
    ],
    [
      { LANE_SUBSCRIPTION_TOKEN: TOKEN, LANE_FALLBACK_TOKEN: FALLBACK_TOKEN },
      3,
    ],
  ]) {
    assert.throws(
      () => readConfig(configEnv(overrides)),
      (error) =>
        error instanceof LaneError &&
        error.message.startsWith(`${count} credentials: set exactly one`),
    );
  }
  assert.equal(readConfig(configEnv()).fallbackReady, false);
  assert.equal(
    readConfig(configEnv({ LANE_FALLBACK_READY: "false" })).fallbackReady,
    false,
  );
  assert.equal(
    readConfig(configEnv({ LANE_FALLBACK_READY: "true" })).fallbackReady,
    true,
  );
  assert.equal(
    readConfig(configEnv({ LANE_FALLBACK_READY: "true" })).handoffOnly,
    false,
  );
  const last = readConfig(configEnv({ LANE_FALLBACK_READY: "handoff-only" }));
  assert.deepEqual([last.fallbackReady, last.handoffOnly], [true, true]);
  for (const value of ["True", "1", "yes", "Handoff-only"]) {
    assert.throws(
      () => readConfig(configEnv({ LANE_FALLBACK_READY: value })),
      (error) =>
        error instanceof LaneError && /fallback-ready/u.test(error.message),
      JSON.stringify(value),
    );
  }
});

test("a leg's files go to LANE_RESULTS_DIR, and LANE_READ_ONLY_PATHS are bound read-only but not chmod-locked", () => {
  const base = readConfig(configEnv());
  assert.equal(base.resultsDir, base.workDir);
  assert.deepEqual(base.readOnlyExtra, []);
  const dir = makeTemporaryDirectory("lane-extra-");
  const extra = path.join(dir, "output");
  fs.writeFileSync(extra, "");
  const config = readConfig(
    configEnv({ LANE_RESULTS_DIR: dir, LANE_READ_ONLY_PATHS: `${extra}\n\n` }),
  );
  assert.equal(config.resultsDir, dir);
  assert.deepEqual(config.readOnlyExtra, [extra]);
  assert.ok(readOnlyPaths(config, {}).includes(extra));
  for (const bad of [
    { LANE_RESULTS_DIR: "relative" },
    { LANE_READ_ONLY_PATHS: "relative" },
  ]) {
    assert.throws(
      () => readConfig(configEnv(bad)),
      LaneError,
      JSON.stringify(bad),
    );
  }
  const modes = [];
  lockTrees([dir], modes);
  assert.equal(fs.statSync(extra).mode & 0o222, 0);
  restoreModes(modes);
  assert.notEqual(fs.statSync(extra).mode & 0o200, 0);
});

test("readConfig refuses bypass and bad values", async () => {
  assert.throws(
    () => readConfig(configEnv({ LANE_PERMISSION_MODE: "bypassPermissions" })),
    /permission-mode/u,
  );
  assert.throws(
    () => readConfig(configEnv({ LANE_MAX_TURNS: "0" })),
    /max-turns/u,
  );
  assert.throws(() => readConfig(configEnv({ LANE_MODEL: "a b" })), /model/u);
  assert.throws(() => readConfig(configEnv({ LANE_NAME: "" })), /lane/u);
  assert.throws(() => readConfig(configEnv({ LANE_ROLE: "Reviews" })), /role/u);
  assert.throws(
    () =>
      readConfig(
        configEnv({
          LANE_ALLOWED_TOOLS: "Read\n--dangerously-skip-permissions",
        }),
      ),
    /allowed-tools/u,
  );
  assert.throws(
    () => readConfig(configEnv({ LANE_DISALLOWED_TOOLS: "-x" })),
    /disallowed-tools/u,
  );
  assert.throws(
    () => readConfig(configEnv({ LANE_JSON_SCHEMA_FILE: "/nonexistent.json" })),
    /json-schema-file/u,
  );
});

test("an empty effort leaves --effort out; an invalid one still fails", async () => {
  const config = readConfig(configEnv({ LANE_EFFORT: "" }));
  assert.equal(config.effort, "");
  assert.equal(cliArgs(config).includes("--effort"), false);
  const set = cliArgs(readConfig(configEnv()));
  assert.equal(set[set.indexOf("--effort") + 1], "medium");
  const invalid = configEnv({ LANE_EFFORT: "High" });
  assert.throws(() => readConfig(invalid), /effort/u);
});

test("the sandbox settings pass by default; sandbox false omits them; other values fail", async () => {
  const settings = (args) =>
    args.flatMap((arg, i) => (arg === "--settings" ? [args[i + 1]] : []));
  const expected = [
    JSON.stringify({
      sandbox: {
        enabled: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
        network: { allowedDomains: ["github.com", "api.github.com"] },
      },
    }),
  ];
  for (const value of [undefined, "", "true", " true "]) {
    const config = readConfig(configEnv({ LANE_SANDBOX: value }));
    assert.equal(config.sandbox, true, String(value));
    assert.deepEqual(settings(cliArgs(config)), expected, String(value));
  }
  assert.equal(SANDBOX_SETTINGS, expected[0]);
  const off = readConfig(configEnv({ LANE_SANDBOX: "false" }));
  assert.equal(off.sandbox, false);
  assert.equal(cliArgs(off).includes("--settings"), false);
  for (const value of ["no", "False", "0"]) {
    assert.throws(
      () => readConfig(configEnv({ LANE_SANDBOX: value })),
      (error) =>
        error instanceof LaneError &&
        error.message ===
          `sandbox ${JSON.stringify(value)} is not true, false or empty`,
      value,
    );
  }
});

test("block-outside-reads off leaves the settings byte-identical; on adds the read block beside the sandbox and needs CLI 2.1.257", async () => {
  const settings = (args) =>
    args.flatMap((arg, i) => (arg === "--settings" ? [args[i + 1]] : []));
  for (const value of [undefined, "", "false", " false "]) {
    const config = readConfig(configEnv({ LANE_BLOCK_OUTSIDE_READS: value }));
    assert.equal(config.blockOutsideReads, false, String(value));
    assert.deepEqual(
      settings(cliArgs(config)),
      [SANDBOX_SETTINGS],
      String(value),
    );
    const unsandboxed = readConfig(
      configEnv({ LANE_BLOCK_OUTSIDE_READS: value, LANE_SANDBOX: "false" }),
    );
    assert.equal(
      cliArgs(unsandboxed).includes("--settings"),
      false,
      String(value),
    );
  }
  const on = readConfig(configEnv({ LANE_BLOCK_OUTSIDE_READS: "true" }));
  assert.equal(on.blockOutsideReads, true);
  assert.deepEqual(
    settings(cliArgs(on)).map((s) => JSON.parse(s)),
    [
      {
        ...JSON.parse(SANDBOX_SETTINGS),
        permissions: { blockReadsOutsideWorkingDirectories: true },
      },
    ],
  );
  const unsandboxed = readConfig(
    configEnv({ LANE_BLOCK_OUTSIDE_READS: "true", LANE_SANDBOX: "false" }),
  );
  assert.deepEqual(
    settings(cliArgs(unsandboxed)).map((s) => JSON.parse(s)),
    [{ permissions: { blockReadsOutsideWorkingDirectories: true } }],
  );
  for (const value of ["yes", "True", "1"]) {
    assert.throws(
      () => readConfig(configEnv({ LANE_BLOCK_OUTSIDE_READS: value })),
      (error) =>
        error instanceof LaneError &&
        error.message ===
          `block-outside-reads ${JSON.stringify(value)} is not true, false or empty`,
      value,
    );
  }
  for (const version of ["2.1.257", "2.2.0", "3.0.0"]) {
    assert.equal(
      readConfig(
        configEnv({
          LANE_BLOCK_OUTSIDE_READS: "true",
          LANE_CLI_VERSION: version,
        }),
      ).blockOutsideReads,
      true,
      version,
    );
  }
  for (const version of ["2.1.256", "2.0.999", "1.9.300"]) {
    assert.throws(
      () =>
        readConfig(
          configEnv({
            LANE_BLOCK_OUTSIDE_READS: "true",
            LANE_CLI_VERSION: version,
          }),
        ),
      (error) =>
        error instanceof LaneError &&
        error.message ===
          `block-outside-reads needs Claude Code 2.1.257 or later; cli-version is ${JSON.stringify(version)}`,
      version,
    );
  }
  assert.equal(
    readConfig(configEnv({ LANE_CLI_VERSION: "2.1.100" })).blockOutsideReads,
    false,
    "an older CLI is fine while the block is off",
  );
  const cli = readAction("run-claude-cli");
  const run = cli.runs.steps.find((s) => s.id === "run");
  assert.equal(run.env.LANE_BLOCK_OUTSIDE_READS, "false");
  assert.equal(run.env.OPTIONS_JSON, `\${{ inputs.options-json }}`);
});

test("the sandbox default is true and options-json reaches both the isolation and run steps", async () => {
  const cli = readAction("run-claude-cli");
  for (const id of ["isolation", "run"]) {
    const step = cli.runs.steps.find((s) => s.id === id);
    assert.equal(step.env.LANE_SANDBOX, "true", id);
    assert.equal(step.env.OPTIONS_JSON, `\${{ inputs.options-json }}`, id);
  }
});

test("disallow-mcp appends mcp__* by default, deduplicates, opts out with false, and fails on other values", async () => {
  const disallowed = (args) => {
    const at = args.indexOf("--disallowedTools");
    if (at < 0) return [];
    const end = args.findIndex((arg, i) => i > at && arg.startsWith("--"));
    return args.slice(at + 1, end < 0 ? undefined : end);
  };
  for (const value of [undefined, "", "true", " true "]) {
    const empty = readConfig(
      configEnv({ LANE_DISALLOW_MCP: value, LANE_DISALLOWED_TOOLS: "" }),
    );
    assert.equal(empty.disallowMcp, true, String(value));
    assert.deepEqual(disallowed(cliArgs(empty)), ["mcp__*"], String(value));

    const combined = readConfig(
      configEnv({
        LANE_DISALLOW_MCP: value,
        LANE_DISALLOWED_TOOLS: "Bash\nWebFetch",
      }),
    );
    assert.deepEqual(
      disallowed(cliArgs(combined)),
      ["Bash", "WebFetch", "mcp__*"],
      String(value),
    );

    const deduped = readConfig(
      configEnv({
        LANE_DISALLOW_MCP: value,
        LANE_DISALLOWED_TOOLS: "Bash\nmcp__*\nWebFetch",
      }),
    );
    assert.deepEqual(
      disallowed(cliArgs(deduped)),
      ["Bash", "mcp__*", "WebFetch"],
      String(value),
    );
  }

  const offEmpty = readConfig(
    configEnv({ LANE_DISALLOW_MCP: "false", LANE_DISALLOWED_TOOLS: "" }),
  );
  assert.equal(offEmpty.disallowMcp, false);
  assert.equal(cliArgs(offEmpty).includes("--disallowedTools"), false);

  const offWithList = readConfig(
    configEnv({ LANE_DISALLOW_MCP: "false", LANE_DISALLOWED_TOOLS: "Bash" }),
  );
  assert.deepEqual(disallowed(cliArgs(offWithList)), ["Bash"]);

  for (const value of ["no", "False", "0"]) {
    assert.throws(
      () => readConfig(configEnv({ LANE_DISALLOW_MCP: value })),
      (error) =>
        error instanceof LaneError &&
        error.message ===
          `disallow-mcp ${JSON.stringify(value)} is not true, false or empty`,
      value,
    );
  }
});

test("the disallow-mcp option defaults to true and reaches run-claude-cli", async () => {
  const action = readAction("run-claude-cli");
  const step = action.runs.steps.find((s) => s.id === "run");
  assert.equal(step.env.LANE_DISALLOW_MCP, "true");
  assert.equal(step.env.OPTIONS_JSON, `\${{ inputs.options-json }}`);
});

test("plugin-dirs pass as --plugin-dir and --add-dir, add-dirs as --add-dir, resolved in the workspace", async () => {
  const workspace = path.join(root, "workspace");
  for (const dir of ["plugins/review", "plugins/tidy", "docs"]) {
    fs.mkdirSync(path.join(workspace, dir), { recursive: true });
  }
  const config = readConfig(
    configEnv({
      GITHUB_WORKSPACE: workspace,
      LANE_PLUGIN_DIRS: "plugins/review\n\n  ./plugins/tidy  \n",
      LANE_ADD_DIRS: `${workspace}/docs`,
    }),
  );
  const review = path.join(workspace, "plugins", "review");
  const tidy = path.join(workspace, "plugins", "tidy");
  const docs = path.join(workspace, "docs");
  assert.deepEqual(config.pluginDirs, [review, tidy]);
  assert.deepEqual(config.addDirs, [docs]);
  const args = cliArgs(config);
  assert.ok(args.includes("--restricted"));
  const pairs = (flag) =>
    args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
  assert.deepEqual(pairs("--plugin-dir"), [review, tidy]);
  assert.deepEqual(pairs("--add-dir"), [review, tidy, docs]);
  const none = cliArgs(readConfig(configEnv()));
  assert.equal(none.includes("--plugin-dir"), false);
  assert.equal(none.includes("--add-dir"), false);
});

test("plugin-dirs and add-dirs refuse paths outside the workspace", async () => {
  const workspace = path.join(root, "workspace-refusals");
  fs.mkdirSync(path.join(workspace, "plugin"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "file.md"), "");
  fs.symlinkSync(root, path.join(workspace, "escape"));
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  for (const [input, entry, refusal] of [
    ["LANE_PLUGIN_DIRS", "plugin/../plugin", /'\.\.'/u],
    ["LANE_ADD_DIRS", "../outside", /'\.\.'/u],
    ["LANE_ADD_DIRS", outside, /inside GITHUB_WORKSPACE/u],
    ["LANE_PLUGIN_DIRS", "escape", /inside GITHUB_WORKSPACE/u],
    ["LANE_ADD_DIRS", "absent", /existing directory/u],
    ["LANE_PLUGIN_DIRS", "file.md", /existing directory/u],
  ]) {
    assert.throws(
      () =>
        readConfig(configEnv({ GITHUB_WORKSPACE: workspace, [input]: entry })),
      (error) =>
        error instanceof LaneError &&
        error.message.startsWith(
          input === "LANE_PLUGIN_DIRS" ? "plugin-dirs" : "add-dirs",
        ) &&
        refusal.test(error.message),
      `${input}=${entry}`,
    );
  }
  assert.throws(
    () => readConfig(configEnv({ LANE_PLUGIN_DIRS: "plugin" })),
    /plugin-dirs.*GITHUB_WORKSPACE/u,
  );
});
