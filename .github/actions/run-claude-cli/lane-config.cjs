"use strict";

const fs = require("node:fs");
const path = require("node:path");

const {
  mergeActionOptions,
} = require("../../scripts/merge-action-options.mts");
const {
  resolveNpmToolVersion,
} = require("../../scripts/resolve-npm-tool-version.cjs");
const {
  CLI_PACKAGE,
  FALLBACK_SECRET,
  LaneError,
  optedIn,
  sandboxEnabled,
  switchedOn,
} = require("./lane-shared.cjs");
const { PINNED_BASE_URL, expectedBaseUrl } = require("./managed-settings.cjs");
const {
  READ_BLOCK_MIN_CLI,
  READ_BLOCKED_ROOTS,
  cliSupportsReadBlock,
  findRunnerInstallRoot,
  missingRunnerRootProblem,
  runnerRootDenyRead,
  underReadBlockedRoot,
} = require("./runner-root.cjs");

const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,99}$/u;
const KEBAB_PATTERN = /^[a-z][a-z0-9-]{0,39}$/u;
const MODEL_PATTERN = /^[\w.:@[\]-]{1,100}$/u;
const EFFORT_PATTERN = /^[a-z]{1,20}$/u;
const PERMISSION_MODES = new Set([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
]);

function otelReceiverOn(env) {
  return optedIn(env, "LANE_OTEL_RECEIVER", "otel-receiver");
}

function blockOutsideReadsOn(env) {
  if (!optedIn(env, "LANE_BLOCK_OUTSIDE_READS", "block-outside-reads"))
    return false;
  const version = (env.LANE_CLI_VERSION ?? "").trim();
  if (!cliSupportsReadBlock(version)) {
    throw new LaneError(
      `block-outside-reads needs Claude Code ${READ_BLOCK_MIN_CLI.join(".")} or later; cli-version is ${JSON.stringify(version)}`,
    );
  }
  const runnerTemp = (env.RUNNER_TEMP ?? "").trim();
  if (
    sandboxEnabled(env) &&
    (runnerTemp === ""
      ? env.GITHUB_ACTIONS === "true"
      : !underReadBlockedRoot(runnerTemp, env.HOME))
  ) {
    throw new LaneError(
      `block-outside-reads with the sandbox on needs RUNNER_TEMP under the home directory or ${READ_BLOCKED_ROOTS.join(", ")}; it is ${JSON.stringify(runnerTemp)}, so sandboxed commands could read the job's other temporary files`,
    );
  }
  return true;
}

function runnerReadDenies(env, findRoot = findRunnerInstallRoot) {
  if (env.GITHUB_ACTIONS !== "true") return [];
  const runnerRoot = findRoot();
  const problem = missingRunnerRootProblem(runnerRoot, env);
  if (problem !== undefined) throw new LaneError(`run-claude-cli ${problem}`);
  if (runnerRoot === undefined && process.platform === "linux") {
    process.stderr.write(
      "::warning::run-claude-cli found no Runner.Worker ancestor; Claude Code is not denied the runner install root's registration files\n",
    );
  }
  return runnerRootDenyRead(runnerRoot);
}

function required(env, name, pattern, label) {
  const value = (env[name] ?? "").trim();
  if (!pattern.test(value)) {
    throw new LaneError(`${label} ${JSON.stringify(value)} is not valid`);
  }
  return value;
}

function absoluteOr(value, fallback, label) {
  const text = (value ?? "").trim();
  if (text === "") return fallback;
  if (!/^\/.+/u.test(text)) {
    throw new LaneError(`${label} ${JSON.stringify(text)} is not valid`);
  }
  return text;
}

function inputLines(text) {
  return (text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function toolLines(text, label) {
  const rules = inputLines(text);
  if (rules.some((rule) => rule.startsWith("-"))) {
    throw new LaneError(`${label} entries may not start with '-'`);
  }
  return rules;
}

function dirLines(text, label, workspace) {
  const entries = inputLines(text);
  if (entries.length === 0) return [];
  if ((workspace ?? "").trim() === "") {
    throw new LaneError(`${label} needs GITHUB_WORKSPACE to resolve against`);
  }
  const root = fs.realpathSync(workspace.trim());
  return entries.map((entry) => {
    if (entry.split(/[\\/]/u).includes("..")) {
      throw new LaneError(
        `${label} entry ${JSON.stringify(entry)} has a '..' part`,
      );
    }
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(root, entry));
    } catch {
      resolved = "";
    }
    if (resolved === "" || !fs.statSync(resolved).isDirectory()) {
      throw new LaneError(
        `${label} entry ${JSON.stringify(entry)} is not an existing directory`,
      );
    }
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new LaneError(
        `${label} entry ${JSON.stringify(entry)} must resolve inside GITHUB_WORKSPACE`,
      );
    }
    return resolved;
  });
}

const DEFAULT_LANE_PREAMBLE =
  "You are running unattended in GitHub Actions: no person can answer a question or approve a prompt during this run. Report what you did, and anything left undone, on the issue or pull request you were given. When a step needs a person's decision, say so there and apply the repository's human-gated label instead of guessing.";
const STRUCTURED_OUTPUT_LANE_PREAMBLE =
  "You are running unattended in GitHub Actions with no interactive human; record any needed human decision or blocker in your structured output.";

const LANE_SECRET_KEYS = ["api-key", "subscription-token", "fallback-token"];

const LANE_OPTION_SPECS = [
  { key: "lane", envVar: "LANE_NAME", defaultValue: "" },
  { key: "role", envVar: "LANE_ROLE", defaultValue: "" },
  { key: "prompt-file", envVar: "LANE_PROMPT_FILE", defaultValue: "" },
  {
    key: "require-slash-command",
    envVar: "LANE_REQUIRE_SLASH_COMMAND",
    defaultValue: "",
  },
  {
    key: "fallback-prompt-file",
    envVar: "LANE_FALLBACK_PROMPT_FILE",
    defaultValue: "",
  },
  {
    key: "preamble",
    envVar: "LANE_PREAMBLE",
    defaultValue: DEFAULT_LANE_PREAMBLE,
  },
  { key: "fallback-ready", envVar: "LANE_FALLBACK_READY", defaultValue: "" },
  { key: "model", envVar: "LANE_MODEL", defaultValue: "" },
  { key: "effort", envVar: "LANE_EFFORT", defaultValue: "" },
  { key: "max-turns", envVar: "LANE_MAX_TURNS", defaultValue: "" },
  {
    key: "permission-mode",
    envVar: "LANE_PERMISSION_MODE",
    defaultValue: "",
  },
  { key: "allowed-tools", envVar: "LANE_ALLOWED_TOOLS", defaultValue: "" },
  {
    key: "disallowed-tools",
    envVar: "LANE_DISALLOWED_TOOLS",
    defaultValue: "",
  },
  { key: "disallow-mcp", envVar: "LANE_DISALLOW_MCP", defaultValue: "true" },
  { key: "tools", envVar: "LANE_TOOLS", defaultValue: "" },
  { key: "sandbox", envVar: "LANE_SANDBOX", defaultValue: "true" },
  {
    key: "block-outside-reads",
    envVar: "LANE_BLOCK_OUTSIDE_READS",
    defaultValue: "false",
  },
  { key: "live-log", envVar: "LANE_LIVE_LOG", defaultValue: "true" },
  {
    key: "otel-receiver",
    envVar: "LANE_OTEL_RECEIVER",
    defaultValue: "false",
  },
  { key: "plugin-dirs", envVar: "LANE_PLUGIN_DIRS", defaultValue: "" },
  { key: "add-dirs", envVar: "LANE_ADD_DIRS", defaultValue: "" },
  {
    key: "read-only-paths",
    envVar: "LANE_READ_ONLY_PATHS",
    defaultValue: "",
  },
  {
    key: "json-schema-file",
    envVar: "LANE_JSON_SCHEMA_FILE",
    defaultValue: "",
  },
  {
    key: "cli-version",
    envVar: "LANE_CLI_VERSION_INPUT",
    defaultValue: "latest",
  },
  {
    key: "watchdog-max-wait-ms",
    envVar: "LANE_WATCHDOG_MAX_WAIT_MS",
    defaultValue: "1800000",
  },
  {
    key: "leg-timeout-minutes",
    envVar: "LANE_LEG_TIMEOUT_MINUTES",
    defaultValue: "45",
  },
  {
    key: "loopback-base-url",
    envVar: "LANE_LOOPBACK_BASE_URL",
    defaultValue: "",
  },
];

function resolveLaneOptionsEnv(rawEnv) {
  try {
    return mergeActionOptions({
      env: rawEnv,
      specs: LANE_OPTION_SPECS,
      forbiddenKeys: LANE_SECRET_KEYS,
    });
  } catch (error) {
    throw new LaneError(error instanceof Error ? error.message : String(error));
  }
}

function readConfig(rawEnv, options = {}) {
  const env = resolveLaneOptionsEnv(rawEnv);
  const role = required(env, "LANE_ROLE", KEBAB_PATTERN, "role");
  const supplied = [
    ["api-key", env.LANE_API_KEY ?? "", "CLAUDE_API_KEY"],
    [
      "subscription",
      env.LANE_SUBSCRIPTION_TOKEN ?? "",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ],
    ["fallback", env.LANE_FALLBACK_TOKEN ?? "", null],
  ].filter(([, value]) => value !== "");
  if (supplied.length !== 1) {
    throw new LaneError(
      `${supplied.length === 0 ? "no credential" : `${supplied.length} credentials`}: set exactly one of api-key, subscription-token and fallback-token, and run each leg as its own job`,
    );
  }
  const [[legName, value, suffix]] = supplied;
  const name =
    suffix === null
      ? FALLBACK_SECRET
      : `${role.toUpperCase().replaceAll("-", "_")}_${suffix}`;
  if (!NAME_PATTERN.test(name)) {
    throw new LaneError(
      `${legName} secret name ${JSON.stringify(name)} is not an upper-case secret name`,
    );
  }
  // Anthropic bars intermediating Claude.ai credentials, so OAuth legs refuse a proxy
  // (https://code.claude.com/docs/en/legal-and-compliance).
  const base = expectedBaseUrl(env.LANE_LOOPBACK_BASE_URL);
  if (base.problem !== undefined) throw new LaneError(base.problem);
  if (base.baseUrl !== PINNED_BASE_URL && legName !== "api-key") {
    throw new LaneError(
      `loopback-base-url is allowed only on an api-key leg, not the ${legName} leg: an OAuth token may not be routed through a proxy the caller runs`,
    );
  }
  const permissionMode = (env.LANE_PERMISSION_MODE ?? "").trim();
  if (!PERMISSION_MODES.has(permissionMode)) {
    throw new LaneError(
      `permission-mode ${JSON.stringify(permissionMode)} is not one of ${[...PERMISSION_MODES].join(", ")}`,
    );
  }
  const fallbackReady = (env.LANE_FALLBACK_READY ?? "").trim();
  if (!["", "true", "false", "handoff-only"].includes(fallbackReady)) {
    throw new LaneError(
      `fallback-ready ${JSON.stringify(fallbackReady)} is not true, handoff-only, false or empty`,
    );
  }
  const legTimeout = (env.LANE_LEG_TIMEOUT_MINUTES ?? "").trim();
  if (legTimeout !== "" && !/^[1-9]\d{0,3}$/u.test(legTimeout)) {
    throw new LaneError(
      `leg-timeout-minutes ${JSON.stringify(legTimeout)} is not valid`,
    );
  }
  const promptFile = (env.LANE_PROMPT_FILE ?? "").trim();
  if (promptFile === "" || !fs.existsSync(promptFile)) {
    throw new LaneError(
      `prompt-file ${JSON.stringify(promptFile)} does not exist`,
    );
  }
  const requireSlashCommand = (env.LANE_REQUIRE_SLASH_COMMAND ?? "").trim();
  const fallbackPromptFile = (env.LANE_FALLBACK_PROMPT_FILE ?? "").trim();
  if (
    requireSlashCommand !== "" &&
    !/^[a-z0-9][a-z0-9:-]{0,99}$/u.test(requireSlashCommand)
  ) {
    throw new LaneError(
      `require-slash-command ${JSON.stringify(requireSlashCommand)} is not a command name`,
    );
  }
  if ((requireSlashCommand === "") !== (fallbackPromptFile === "")) {
    throw new LaneError(
      "set require-slash-command and fallback-prompt-file together, or neither",
    );
  }
  if (fallbackPromptFile !== "" && !fs.existsSync(fallbackPromptFile)) {
    throw new LaneError(
      `fallback-prompt-file ${JSON.stringify(fallbackPromptFile)} does not exist`,
    );
  }
  const allowedTools = toolLines(env.LANE_ALLOWED_TOOLS, "allowed-tools");
  const disallowedTools = toolLines(
    env.LANE_DISALLOWED_TOOLS,
    "disallowed-tools",
  );
  const tools = toolLines(env.LANE_TOOLS, "tools");
  const pluginDirs = dirLines(
    env.LANE_PLUGIN_DIRS,
    "plugin-dirs",
    env.GITHUB_WORKSPACE,
  );
  const addDirs = dirLines(env.LANE_ADD_DIRS, "add-dirs", env.GITHUB_WORKSPACE);
  const schemaFile = (env.LANE_JSON_SCHEMA_FILE ?? "").trim();
  let jsonSchema = "";
  if (schemaFile !== "") {
    try {
      jsonSchema = JSON.stringify(
        JSON.parse(fs.readFileSync(schemaFile, "utf8")),
      );
    } catch {
      throw new LaneError(
        `json-schema-file ${JSON.stringify(schemaFile)} is not a readable JSON file`,
      );
    }
  }
  const bashDisallowed =
    disallowedTools.some((rule) => /^Bash(?:\(|$)/u.test(rule)) ||
    (allowedTools.length > 0 &&
      !allowedTools.some((rule) => /^Bash(?:\(|$)/u.test(rule)));
  const rawPreamble = env.LANE_PREAMBLE ?? "";
  const preamble =
    rawPreamble === DEFAULT_LANE_PREAMBLE &&
    (schemaFile !== "" || bashDisallowed)
      ? STRUCTURED_OUTPUT_LANE_PREAMBLE
      : rawPreamble;
  return {
    leg: { leg: legName, name, value },
    baseUrl: base.baseUrl,
    fallbackReady: fallbackReady === "true" || fallbackReady === "handoff-only",
    handoffOnly: fallbackReady === "handoff-only",
    lane: required(env, "LANE_NAME", KEBAB_PATTERN, "lane"),
    role,
    model:
      (env.LANE_MODEL ?? "").trim() === ""
        ? ""
        : required(env, "LANE_MODEL", MODEL_PATTERN, "model"),
    effort:
      (env.LANE_EFFORT ?? "").trim() === ""
        ? ""
        : required(env, "LANE_EFFORT", EFFORT_PATTERN, "effort"),
    maxTurns: required(env, "LANE_MAX_TURNS", /^[1-9]\d{0,5}$/u, "max-turns"),
    permissionMode,
    sandbox: sandboxEnabled(env),
    disallowMcp: switchedOn(env, "LANE_DISALLOW_MCP", "disallow-mcp"),
    liveLog: switchedOn(env, "LANE_LIVE_LOG", "live-log"),
    otelReceiver: otelReceiverOn(env),
    blockOutsideReads: blockOutsideReadsOn(env),
    denyRead: runnerReadDenies(env, options.findRunnerRoot),
    watchdogMaxWaitMs: required(
      env,
      "LANE_WATCHDOG_MAX_WAIT_MS",
      /^[1-9]\d{0,9}$/u,
      "watchdog-max-wait-ms",
    ),
    legTimeoutMs: legTimeout === "" ? 0 : Number(legTimeout) * 60_000,
    cliVersion: required(
      env,
      "LANE_CLI_VERSION",
      /^\d+\.\d+\.\d+$/u,
      "cli-version",
    ),
    cliPath: required(env, "LANE_CLI_PATH", /^\/.+/u, "cli path"),
    promptFile,
    ...(requireSlashCommand === ""
      ? {}
      : { requireSlashCommand, fallbackPromptFile }),
    preamble,
    allowedTools,
    disallowedTools,
    tools,
    pluginDirs,
    addDirs,
    jsonSchema,
    workDir: required(env, "LANE_WORK_DIR", /^\/.+/u, "work dir"),
    resultsDir: absoluteOr(
      env.LANE_RESULTS_DIR,
      (env.LANE_WORK_DIR ?? "").trim(),
      "results dir",
    ),
    readOnlyExtra: (env.LANE_READ_ONLY_PATHS ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => absoluteOr(line, "", "read-only path")),
    runId: (env.GITHUB_RUN_ID ?? "").trim(),
  };
}

function resolveCliVersion(input, npmView) {
  const wanted = (input ?? "").trim() || "latest";
  const candidate =
    wanted === "latest" ? String(npmView() ?? "").trim() : wanted;
  let resolved;
  try {
    resolved = resolveNpmToolVersion({
      versionInput: candidate,
      fallbackVersion: "0.0.0",
      packageName: CLI_PACKAGE,
      packageJsonPath: "/nonexistent/package.json",
    });
  } catch (error) {
    throw new LaneError(`cli-version: ${error.message}`);
  }
  const { version, source } = resolved;
  if (source !== "input") {
    throw new LaneError(
      `cli-version must resolve to an exact major.minor.patch, got ${JSON.stringify(candidate)}`,
    );
  }
  return version;
}

module.exports = {
  READ_BLOCKED_ROOTS,
  readConfig,
  resolveCliVersion,
  resolveLaneOptionsEnv,
};
