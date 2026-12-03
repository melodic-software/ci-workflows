"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn: spawnAsync, spawnSync } = require("node:child_process");

const {
  apiErrorFacts,
  classifyExecutionFile,
  creditStopResetsAt,
  isCreditStop,
  limitStopFrom,
  rateLimitWindows,
  readMessages,
  readRunRecord,
  runContext,
} = require("../report-lane-outcome/classify.cjs");
const {
  resolveNpmToolVersion,
} = require("../../scripts/resolve-npm-tool-version.cjs");
const {
  PINNED_BASE_URL,
  expectedBaseUrl,
  settingsProblem,
} = require("./managed-settings.cjs");
const { startOtlpReceiver } = require("./otlp-receiver.cjs");

const CLI_PACKAGE = "@anthropic-ai/claude-code";
const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,99}$/u;
const KEBAB_PATTERN = /^[a-z][a-z0-9-]{0,39}$/u;
const MODEL_PATTERN = /^[\w.:@[\]-]{1,100}$/u;
const EFFORT_PATTERN = /^[a-z]{1,20}$/u;
const TOOL_NAME_PATTERN = /^[\w.:-]{1,100}$/u;
const PERMISSION_MODES = new Set([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
]);
const CREDENTIAL_VARIABLES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_ENTRYPOINT",
  "LANE_API_KEY",
  "LANE_SUBSCRIPTION_TOKEN",
  "LANE_FALLBACK_TOKEN",
];
const FALLBACK_SECRET = "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN";
const KEY_SHAPE = /sk-ant-[A-Za-z0-9_-]{8,}/u;
const FILE_COMMAND_VARIABLES = [
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
];
const MAX_LEG_STDOUT_BYTES = 256 * 1024 * 1024;
const LIVE_VALUE_CHARS = 200;
const LIVE_WITHHELD = "[line withheld: it matched the credential check]";
const OTEL_FILE = "otel.jsonl";
const OTEL_INHERITED =
  /^(?:OTEL_|CLAUDE_CODE_OTEL_|BETA_TRACING_ENDPOINT$|ENABLE_BETA_TRACING_DETAILED$)/u;
const OTEL_WARNINGS = {
  start:
    "the telemetry receiver did not start, so this leg ran without telemetry",
  empty: "the telemetry receiver got nothing from this leg",
  capped:
    "the telemetry limit was reached, so part of this leg's telemetry is left out",
  credential: "the leg's telemetry held a credential and is left out",
  failed: "the leg's telemetry could not be kept",
};
const NPM_REGISTRY = "https://registry.npmjs.org/";
// Signed manifests start at 2.1.89; manifest location and key as
// https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing
const RELEASES_URL = "https://downloads.claude.ai/claude-code-releases";
const SIGNING_KEY_URL = "https://downloads.claude.ai/keys/claude-code.asc";
const SIGNING_KEY_FINGERPRINT = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE"; // gitleaks:allow (public key fingerprint)
const DOCKER_SOCKET = "/var/run/docker.sock";
const BWRAP_PROBE = ["--unshare-pid", "--dev-bind", "/", "/", "true"];
// On Linux the sandbox needs bubblewrap, and socat for its network proxy
// (https://code.claude.com/docs/en/sandboxing).
const SANDBOX_SETTINGS = JSON.stringify({
  sandbox: {
    enabled: true,
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    network: { allowedDomains: ["github.com", "api.github.com"] },
  },
});
const UNSAFE_VARIABLES = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
]);
const NEXT_STEPS = {
  "": { note: "" },
  "credit-stop": {
    note: "credits used up: the subscription job runs; the owner rotates a key by hand when needed",
  },
  auth: {
    statuses: [401, 402],
    note: "credential unusable: 401 or 402 hands off to the subscription job, 403 (permission) stops the run; the owner fixes the key by hand",
  },
  "rate-limit": { note: "limit stop: rerun after the reset" },
  overloaded: { note: "API overloaded: rerun later" },
  "max-turns": {
    note: "turn cap: raise max-turns or narrow the task",
  },
  timeout: {
    note: "leg timeout: raise leg-timeout-minutes or narrow the task",
  },
  other: { note: "see the step log" },
};

const FALLBACK_NOTES = {
  auth: "credential refused: the fallback job runs instead; the owner replaces the secret",
  "credit-stop": "credits used up: the fallback job runs instead",
  "limit-stop": "limit stop: the fallback job runs instead",
};

const LAST_LEG_NOTES = {
  auth: "credential refused: handed off, no further leg runs; the owner replaces the secret",
  "credit-stop": "credits used up: handed off, no further leg runs",
  "limit-stop": "limit stop: handed off, no further leg runs",
};

function nextStep(failureClass) {
  return Object.hasOwn(NEXT_STEPS, failureClass)
    ? NEXT_STEPS[failureClass]
    : NEXT_STEPS.other;
}

function handoffReason(
  leg,
  failureClass,
  apiErrorStatus,
  { fallbackReady = false, limitStop = false, creditStop = false } = {},
) {
  const refused =
    failureClass === "auth" &&
    NEXT_STEPS.auth.statuses.includes(apiErrorStatus);
  if (leg.leg === "api-key") {
    if (failureClass === "credit-stop") return "credit-stop";
    return refused ? "auth" : "";
  }
  if (leg.leg !== "subscription" || !fallbackReady || failureClass === "") {
    return "";
  }
  if (creditStop) return "credit-stop";
  if (refused) return "auth";
  return failureClass === "rate-limit" && limitStop ? "limit-stop" : "";
}

class LaneError extends Error {
  constructor(message) {
    super(message);
    this.name = "LaneError";
  }
}

function switchedOn(env, name, label) {
  const value = (env[name] ?? "").trim();
  if (!["", "true", "false"].includes(value)) {
    throw new LaneError(
      `${label} ${JSON.stringify(value)} is not true, false or empty`,
    );
  }
  return value !== "false";
}

function sandboxEnabled(env) {
  return switchedOn(env, "LANE_SANDBOX", "sandbox");
}

function optedIn(env, name, label) {
  const value = (env[name] ?? "").trim();
  if (!["", "true", "false"].includes(value)) {
    throw new LaneError(
      `${label} ${JSON.stringify(value)} is not true, false or empty`,
    );
  }
  return value === "true";
}

function otelReceiverOn(env) {
  return optedIn(env, "LANE_OTEL_RECEIVER", "otel-receiver");
}

// Claude Code reads the block-outside-reads key from 2.1.257 on
// (https://code.claude.com/docs/en/settings-reference).
const READ_BLOCK_MIN_CLI = [2, 1, 257];
function blockOutsideReadsOn(env) {
  if (!optedIn(env, "LANE_BLOCK_OUTSIDE_READS", "block-outside-reads"))
    return false;
  const version = (env.LANE_CLI_VERSION ?? "").trim();
  const parts = version.split(".").map(Number);
  const i = READ_BLOCK_MIN_CLI.findIndex((min, at) => parts[at] !== min);
  if (
    parts.length !== 3 ||
    parts.some(Number.isNaN) ||
    (i !== -1 && parts[i] < READ_BLOCK_MIN_CLI[i])
  ) {
    throw new LaneError(
      `block-outside-reads needs Claude Code ${READ_BLOCK_MIN_CLI.join(".")} or later; cli-version is ${JSON.stringify(version)}`,
    );
  }
  return true;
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

function readConfig(env) {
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
  return {
    leg: { leg: legName, name, value },
    baseUrl: base.baseUrl,
    fallbackReady: fallbackReady === "true" || fallbackReady === "handoff-only",
    handoffOnly: fallbackReady === "handoff-only",
    lane: required(env, "LANE_NAME", KEBAB_PATTERN, "lane"),
    role,
    model: required(env, "LANE_MODEL", MODEL_PATTERN, "model"),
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
    preamble: env.LANE_PREAMBLE ?? "",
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

function traceParent(baseEnv, leg, config) {
  const { traceId } = runContext({
    runId: baseEnv.GITHUB_RUN_ID,
    runAttempt: baseEnv.GITHUB_RUN_ATTEMPT,
  });
  if (traceId === null) return null;
  const parentId = crypto
    .createHash("sha256")
    .update(
      `run-claude-cli:${traceId}:${baseEnv.GITHUB_JOB}:${config.lane}:${leg.name}`,
    )
    .digest("hex")
    .slice(0, 16);
  return `00-${traceId}-${parentId}-01`;
}

function legEnv(baseEnv, leg, config, otelEndpoint = null) {
  const env = { ...baseEnv };
  for (const name of CREDENTIAL_VARIABLES) delete env[name];
  for (const name of FILE_COMMAND_VARIABLES) delete env[name];
  delete env.TRACEPARENT;
  delete env.TRACESTATE;
  const traceparent = traceParent(baseEnv, leg, config);
  if (traceparent !== null) env.TRACEPARENT = traceparent;
  if (leg.leg === "api-key") env.ANTHROPIC_API_KEY = leg.value;
  else env.CLAUDE_CODE_OAUTH_TOKEN = leg.value;
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  env.CLAUDE_CODE_RETRY_WATCHDOG = "1";
  env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS = config.watchdogMaxWaitMs;
  if (otelEndpoint !== null) {
    for (const name of Object.keys(env)) {
      if (OTEL_INHERITED.test(name)) delete env[name];
    }
    Object.assign(env, {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_ENDPOINT: otelEndpoint,
    });
  }
  return env;
}

function settingsArgs(config) {
  if (!config.blockOutsideReads)
    return config.sandbox ? ["--settings", SANDBOX_SETTINGS] : [];
  const settings = {
    ...(config.sandbox ? JSON.parse(SANDBOX_SETTINGS) : {}),
    permissions: { blockReadsOutsideWorkingDirectories: true },
  };
  return ["--settings", JSON.stringify(settings)];
}

function cliArgs(config) {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    config.model,
    ...(config.effort === "" ? [] : ["--effort", config.effort]),
    "--max-turns",
    config.maxTurns,
    "--permission-mode",
    config.permissionMode,
    "--permission-prompts",
    "none",
    "--restricted",
    "--strict-mcp-config",
    "--no-session-persistence",
    // --restricted loads only managed settings and --settings, and confines file tools
    // to working directories (https://code.claude.com/docs/en/cli-reference).
    ...settingsArgs(config),
  ];
  const pluginDirs = config.pluginDirs ?? [];
  for (const dir of pluginDirs) args.push("--plugin-dir", dir);
  for (const dir of new Set([...pluginDirs, ...(config.addDirs ?? [])])) {
    args.push("--add-dir", dir);
  }
  if (config.tools.length > 0) args.push("--tools", config.tools.join(","));
  if (config.jsonSchema !== "") args.push("--json-schema", config.jsonSchema);
  const disallowedTools = [...(config.disallowedTools ?? [])];
  if (config.disallowMcp && !disallowedTools.includes("mcp__*")) {
    disallowedTools.push("mcp__*");
  }
  if (disallowedTools.length > 0) {
    args.push("--disallowedTools", ...disallowedTools);
  }
  if (config.allowedTools.length > 0) {
    args.push("--allowedTools", ...config.allowedTools);
  }
  return args;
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

function promptText(config, file = config.promptFile) {
  const prompt = fs.readFileSync(file, "utf8");
  if (prompt.trim() === "") throw new LaneError("prompt-file is empty");
  const preamble = config.preamble.trim();
  return preamble === "" ? prompt : `${preamble}\n\n${prompt}`;
}

function linesToMessages(text) {
  const messages = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      messages.push(JSON.parse(line));
    } catch {}
  }
  return messages;
}

function finalResult(messages) {
  return messages.findLast((message) => message?.type === "result");
}

function apiErrorStatus(messages) {
  const status = messages.at(-1)?.api_error_status;
  return Number.isInteger(status) ? status : null;
}

function cliMessage(messages, failureClass) {
  if (failureClass !== "credit-stop" && failureClass !== "rate-limit")
    return null;
  const result = finalResult(messages);
  const assistants = messages.filter((m) => m?.type === "assistant");
  const modelWrote =
    assistants.some((m) => typeof m.error !== "string") ||
    (result?.usage?.output_tokens ?? 0) !== 0;
  if (modelWrote || typeof result?.result !== "string") return null;
  const line = result.result.split("\n")[0].replaceAll("::", ": :").trim();
  return line === "" ? null : line.slice(0, 200);
}

function legRecord({
  config,
  leg,
  startedAt,
  endedAt,
  exitCode,
  messages,
  failureClass,
  resets,
  next,
  message = null,
}) {
  const result = finalResult(messages) ?? {};
  const denials = Array.isArray(result.permission_denials)
    ? result.permission_denials
    : [];
  const usage = result.usage ?? {};
  const count = (value) =>
    Number.isInteger(value) && value >= 0 ? value : null;
  const amount = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : null;
  const modelUsage =
    result.modelUsage && typeof result.modelUsage === "object"
      ? result.modelUsage
      : {};
  const facts = failureClass === "" ? {} : apiErrorFacts(messages);
  return {
    run_id: config.runId,
    lane: config.lane,
    role: config.role,
    leg: 1,
    credential: leg.leg,
    secret: leg.name,
    cli_version: config.cliVersion,
    model: config.model,
    permission_mode: config.permissionMode,
    started_at: startedAt,
    ended_at: endedAt,
    duration_ms: count(result.duration_ms),
    exit_code: exitCode,
    total_cost_usd: amount(result.total_cost_usd),
    models_used: Object.fromEntries(
      Object.entries(modelUsage).map(([name, u]) => [
        name,
        {
          cost_usd: amount(u?.costUSD),
          input_tokens: count(u?.inputTokens),
          output_tokens: count(u?.outputTokens),
        },
      ]),
    ),
    num_turns: count(result.num_turns),
    is_error: typeof result.is_error === "boolean" ? result.is_error : null,
    class: failureClass,
    api_error_status: apiErrorStatus(messages),
    error_type: facts.errorType ?? null,
    error_code: facts.errorCode ?? null,
    request_id: facts.requestId ?? null,
    message: message ?? cliMessage(messages, failureClass),
    resets,
    usage: {
      input_tokens: count(usage.input_tokens),
      output_tokens: count(usage.output_tokens),
      cache_read_input_tokens: count(usage.cache_read_input_tokens),
      cache_creation_input_tokens: count(usage.cache_creation_input_tokens),
    },
    rate_limits: Object.fromEntries(
      Object.entries(rateLimitWindows(messages)).map(([window, info]) => [
        window,
        {
          utilization: info.utilization,
          resets_at: info.resetsAt,
          status: info.status,
        },
      ]),
    ),
    denials: {
      count: denials.length,
      tools: [
        ...new Set(
          denials
            .map((d) => d?.tool_name)
            .filter((name) => TOOL_NAME_PATTERN.test(name ?? "")),
        ),
      ],
    },
    next,
  };
}

const USAGE_WARNING_UTILIZATION = 0.7;

function usageWarning(record) {
  const near = Object.entries(record.rate_limits ?? {}).filter(
    ([, info]) =>
      info.status !== "allowed" ||
      (info.utilization ?? 0) >= USAGE_WARNING_UTILIZATION,
  );
  if (near.length === 0) return null;
  const windows = near.map(([window, info]) =>
    [
      `window=${window}`,
      info.utilization === null ? "" : `utilization=${info.utilization}`,
      `status=${info.status}`,
      info.resets_at === null ? "" : `resets=${info.resets_at}`,
    ]
      .filter(Boolean)
      .join(" "),
  );
  return `::warning title=run-claude-cli usage::${record.secret} is near a subscription usage limit: ${windows.join("; ")}`;
}

function holdsCredential(text, secretValues) {
  if (KEY_SHAPE.test(text)) return true;
  return secretValues.some(
    (value) => value.length >= 8 && text.includes(value),
  );
}

function fileClean(file, secretValues) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  return !holdsCredential(text, secretValues);
}

const LIMIT_MASKED_CLASSES = new Set(["timeout", "other"]);

function rejectionInForce(messages) {
  const at = messages.findLastIndex(
    (message) => message?.type === "rate_limit_event",
  );
  return (
    at !== -1 &&
    messages[at].rate_limit_info?.status === "rejected" &&
    !messages
      .slice(at + 1)
      .some(
        (message) => message?.type === "assistant" || message?.type === "user",
      )
  );
}

function judgeLeg({
  leg,
  executionFile,
  exitCode,
  timedOut,
  maxTurns,
  limitResets = null,
}) {
  const messages = readMessages(executionFile) ?? [];
  if (limitResets !== null) {
    return { failureClass: "rate-limit", resets: limitResets, messages };
  }
  const result = finalResult(messages);
  if (!timedOut && exitCode === 0 && result && result.is_error === false) {
    return { failureClass: "", resets: null, messages };
  }
  let { failureClass } = classifyExecutionFile(executionFile, {
    timedOut,
    maxTurns,
    detectCreditStop: leg.leg === "api-key",
    exitCode,
  });
  if (failureClass === "credit-stop") {
    return { failureClass, resets: creditStopResetsAt(messages), messages };
  }
  const { resetsAt } = readRunRecord(executionFile);
  if (
    leg.leg !== "api-key" &&
    resetsAt !== null &&
    LIMIT_MASKED_CLASSES.has(failureClass) &&
    rejectionInForce(messages)
  ) {
    failureClass = "rate-limit";
  }
  return {
    failureClass,
    resets: failureClass === "rate-limit" ? resetsAt : null,
    messages,
  };
}

function snapshotFiles(baseEnv) {
  const snapshots = [];
  for (const name of FILE_COMMAND_VARIABLES) {
    const file = (baseEnv[name] ?? "").trim();
    if (file === "" || !fs.existsSync(file)) continue;
    snapshots.push({ file, content: fs.readFileSync(file) });
  }
  return snapshots;
}

function restoreFiles(snapshots) {
  for (const { file, content } of snapshots) {
    if (!fs.existsSync(file) || !fs.readFileSync(file).equals(content)) {
      fs.writeFileSync(file, content);
    }
  }
}

function readOnlyPaths(config, baseEnv, files = []) {
  const runnerWorkspace = (baseEnv.RUNNER_WORKSPACE ?? "").trim();
  return [
    path.join(config.workDir, "cli"),
    runnerWorkspace === ""
      ? ""
      : path.join(path.dirname(runnerWorkspace), "_actions"),
    ...files,
    ...(config.readOnlyExtra ?? []),
  ].filter((dir) => dir !== "" && fs.existsSync(dir));
}

function lockTrees(dirs, modes) {
  const walk = (entry) => {
    const info = fs.lstatSync(entry);
    if (info.isSymbolicLink()) return;
    modes.push({ entry, mode: info.mode & 0o7777 });
    fs.chmodSync(entry, info.mode & 0o7555);
    if (info.isDirectory()) {
      for (const name of fs.readdirSync(entry)) walk(path.join(entry, name));
    }
  };
  for (const dir of dirs) walk(dir);
}

function legCommand(config, readOnly) {
  if (readOnly.length === 0) return [config.cliPath, cliArgs(config)];
  return [
    "bwrap",
    [
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
      ...readOnly.flatMap((dir) => ["--ro-bind", dir, dir]),
      "--",
      config.cliPath,
      ...cliArgs(config),
    ],
  ];
}

function restoreModes(modes) {
  for (const { entry, mode } of modes.toReversed()) {
    try {
      fs.chmodSync(entry, mode);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function limitWatch(deadlineMs) {
  let pending = null;
  return (message) => {
    const type = message?.type;
    if (type === "assistant" || type === "user") pending = null;
    else if (type === "rate_limit_event") {
      const { resetsAt } = limitStopFrom([message]);
      pending =
        resetsAt !== null && Date.parse(resetsAt) > deadlineMs()
          ? resetsAt
          : null;
    } else if (
      pending !== null &&
      type === "system" &&
      message.subtype === "api_retry" &&
      message.error_status === 429
    ) {
      return pending;
    }
    return null;
  };
}

function parseLine(line) {
  try {
    return JSON.parse(line.toString("utf8"));
  } catch {
    return null;
  }
}

function liveValue(value, limit) {
  const text =
    typeof value === "string"
      ? value
      : (JSON.stringify(value) ?? String(value));
  const flat = text.replace(/[\r\n]+/gu, " ");
  return limit === undefined || flat.length <= limit
    ? flat
    : `${flat.slice(0, limit)}...`;
}

function toolCallLine(block, limit) {
  const input =
    block.input !== null &&
    typeof block.input === "object" &&
    !Array.isArray(block.input)
      ? block.input
      : {};
  return [
    "tool",
    liveValue(String(block.name ?? ""), limit),
    ...Object.entries(input).map(
      ([name, value]) => `${liveValue(name, limit)}=${liveValue(value, limit)}`,
    ),
  ].join(" ");
}

function liveView(write, secretValues) {
  let turn = 0;
  let inTurn = false;
  return (message) => {
    if (message?.type === "user") inTurn = false;
    if (message?.type !== "assistant" || typeof message.error === "string") {
      return;
    }
    if (!inTurn) {
      turn += 1;
      inTurn = true;
    }
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      let lines = [];
      if (block?.type === "text" && typeof block.text === "string") {
        lines = block.text
          .split(/[\r\n]+/u)
          .filter((line) => line.trim() !== "")
          .map((line) => [line, line]);
      } else if (block?.type === "tool_use") {
        lines = [[toolCallLine(block), toolCallLine(block, LIVE_VALUE_CHARS)]];
      }
      for (const [full, shown] of lines) {
        const held =
          holdsCredential(full, secretValues) ||
          holdsCredential(shown, secretValues);
        write(`[turn ${turn}] ${held ? LIVE_WITHHELD : shown}\n`);
      }
    }
  };
}

function runChild(
  spawn,
  [command, args],
  { env, input, timeoutMs, maxBytes, onLine },
) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const chunks = [];
    let bytes = 0;
    let stopped = null;
    const stop = (reason) => {
      if (stopped !== null) return;
      stopped = reason;
      child.kill("SIGINT");
    };
    const timer = timeoutMs > 0 ? setTimeout(stop, timeoutMs, "timeout") : null;
    let partial = [];
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.stdout.on("data", (chunk) => {
      const kept = chunk.subarray(0, Math.max(0, maxBytes - bytes));
      chunks.push(kept);
      bytes += kept.length;
      let start = 0;
      for (
        let end = kept.indexOf(10, start);
        end !== -1;
        start = end + 1, end = kept.indexOf(10, start)
      ) {
        const line = [...partial, kept.subarray(start, end)];
        partial = [];
        if (stopped === null && onLine(Buffer.concat(line))) stop("limit");
      }
      if (start < kept.length) partial.push(kept.subarray(start));
      if (kept.length < chunk.length) stop("overflow");
    });
    child.on("close", (code) => {
      if (timer !== null) clearTimeout(timer);
      resolve({
        exitCode: Number.isInteger(code) && code >= 0 ? code : null,
        stdout: Buffer.concat(chunks),
        stopped,
      });
    });
  });
}

async function openReceiver(start) {
  try {
    return await start();
  } catch {
    return null;
  }
}

async function keepTelemetry(receiver, config, secretValues) {
  if (receiver === null) return { file: "", warning: OTEL_WARNINGS.start };
  try {
    const { text, dropped } = await receiver.stop();
    if (holdsCredential(text, secretValues)) {
      return { file: "", warning: OTEL_WARNINGS.credential };
    }
    const capped = dropped > 0 ? OTEL_WARNINGS.capped : "";
    if (text === "")
      return { file: "", warning: capped || OTEL_WARNINGS.empty };
    const file = path.join(config.resultsDir || config.workDir, OTEL_FILE);
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return { file, warning: capped };
  } catch {
    return { file: "", warning: OTEL_WARNINGS.failed };
  }
}

async function runLeg(
  config,
  {
    baseEnv = process.env,
    spawn = spawnAsync,
    now = () => new Date(),
    maxStdoutBytes = MAX_LEG_STDOUT_BYTES,
    write = (text) => process.stdout.write(text),
    startReceiver = startOtlpReceiver,
  } = {},
) {
  const prompt = promptText(config);
  const { leg } = config;
  const executionFile = path.join(
    config.resultsDir || config.workDir,
    "leg-1-execution.json",
  );
  const snapshots = snapshotFiles(baseEnv);
  const modes = [];
  let record;
  let judged;
  let reason = "";
  const telemetryOn = config.otelReceiver === true;
  let receiver = null;
  let telemetry = { file: "", warning: "" };
  let slashCommand = "";
  try {
    const readOnly = readOnlyPaths(
      config,
      baseEnv,
      snapshots.map(({ file }) => file),
    );
    const extra = new Set(config.readOnlyExtra ?? []);
    lockTrees(
      readOnly.filter((p) => !extra.has(p)),
      modes,
    );
    if (telemetryOn) receiver = await openReceiver(startReceiver);
    const startedAt = now().toISOString();
    const waitCapMs = Number(config.watchdogMaxWaitMs);
    let limitResets = null;
    const watch = limitWatch(() => now().getTime() + waitCapMs);
    const live =
      config.liveLog === true ? liveView(write, [leg.value]) : () => {};
    const required = config.requireSlashCommand ?? "";
    let input = prompt;
    let child;
    for (;;) {
      let unlisted = false;
      child = await runChild(spawn, legCommand(config, readOnly), {
        env: legEnv(baseEnv, leg, config, receiver?.endpoint ?? null),
        input,
        timeoutMs: config.legTimeoutMs,
        maxBytes: maxStdoutBytes,
        onLine: (line) => {
          const message = parseLine(line);
          if (
            required !== "" &&
            slashCommand === "" &&
            message?.type === "system" &&
            message.subtype === "init"
          ) {
            const listed =
              Array.isArray(message.slash_commands) &&
              message.slash_commands.includes(required);
            slashCommand = listed ? "listed" : "missing";
            if (!listed) {
              unlisted = true;
              return true;
            }
          }
          live(message);
          limitResets = watch(message);
          return limitResets !== null;
        },
      });
      if (!unlisted) break;
      process.stderr.write(
        `run-claude-cli: the CLI's init lists no ${required} command; the leg was stopped and runs fallback-prompt-file\n`,
      );
      input = promptText(config, config.fallbackPromptFile);
    }
    const { exitCode, stdout, stopped } = child;
    const endedAt = now().toISOString();
    fs.writeFileSync(
      path.join(config.resultsDir || config.workDir, "leg-1.jsonl"),
      stdout,
    );
    fs.writeFileSync(
      executionFile,
      JSON.stringify(linesToMessages(stdout.toString("utf8"))),
    );
    let message = null;
    if (stopped === "overflow") {
      message = `CLI stdout passed ${maxStdoutBytes} bytes; the leg was stopped`;
      judged = {
        failureClass: "other",
        resets: null,
        messages: readMessages(executionFile) ?? [],
      };
      process.stderr.write(`run-claude-cli: ${message}\n`);
    } else {
      if (stopped === "limit") {
        process.stderr.write(
          `run-claude-cli: the usage limit resets at ${limitResets}, past the ${waitCapMs} ms wait cap; the leg was stopped\n`,
        );
      }
      judged = judgeLeg({
        leg,
        executionFile,
        exitCode,
        timedOut: stopped === "timeout",
        maxTurns: config.maxTurns,
        limitResets: stopped === "limit" ? limitResets : null,
      });
    }
    reason = handoffReason(
      leg,
      judged.failureClass,
      apiErrorStatus(judged.messages),
      {
        fallbackReady: config.fallbackReady === true,
        limitStop:
          judged.failureClass === "rate-limit" && judged.resets !== null,
        creditStop:
          leg.leg === "subscription" &&
          isCreditStop(judged.messages, { exitCode }),
      },
    );
    record = legRecord({
      config,
      leg,
      startedAt,
      endedAt,
      exitCode,
      messages: judged.messages,
      failureClass: judged.failureClass,
      resets: judged.resets,
      next:
        reason === ""
          ? null
          : leg.leg === "api-key"
            ? "subscription"
            : config.handoffOnly === true
              ? null
              : "fallback",
      message,
    });
  } finally {
    try {
      if (telemetryOn) {
        telemetry = await keepTelemetry(receiver, config, [leg.value]);
      }
    } finally {
      try {
        restoreModes(modes);
      } finally {
        restoreFiles(snapshots);
      }
    }
  }
  const run = readRunRecord(executionFile);
  return {
    records: [record],
    ...(telemetryOn ? { telemetryWarning: telemetry.warning } : {}),
    outputs: {
      "lane-class": judged.failureClass,
      handoff: String(reason !== ""),
      "lane-resets": judged.resets ?? "",
      "lane-turns": run.turns === null ? "" : String(run.turns),
      "lane-models": run.models.join(","),
      credential: leg.name,
      "handoff-reason": reason,
      "execution-file": executionFile,
      ...(telemetryOn ? { "otel-file": telemetry.file } : {}),
      ...(config.requireSlashCommand ? { "slash-command": slashCommand } : {}),
    },
  };
}

function errorTokens(record) {
  return [
    ["api_error_status", record.api_error_status],
    ["error_type", record.error_type],
    ["error_code", record.error_code],
    ["request_id", record.request_id],
  ]
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
}

function stopNote(record, reason) {
  const notes =
    record.next === "fallback"
      ? FALLBACK_NOTES
      : record.next === null
        ? LAST_LEG_NOTES
        : {};
  return Object.hasOwn(notes, reason)
    ? notes[reason]
    : nextStep(record.class).note;
}

function summaryTable(records, reason = "") {
  const cell = (value) =>
    String(value ?? "")
      .replaceAll("|", "\\|")
      .replaceAll("`", "'");
  const rows = records.map(
    (r) =>
      `| ${r.leg} | ${cell(r.secret)} | ${cell(r.class || "success")} | ${cell(errorTokens(r))} | ${cell(r.num_turns)} | ${cell(r.denials.count)} | ${cell(r.resets)} | ${cell(r.next)} | ${cell(stopNote(r, reason))} |`,
  );
  return [
    "| Leg | Secret | Class | Error | Turns | Denials | Resets | Next | Stop |",
    "|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function writeOutputs(outputPath, outputs) {
  const lines = Object.entries(outputs).map(([key, value]) => {
    if (String(value).includes("\n"))
      throw new LaneError(`output ${key} holds a newline`);
    return `${key}=${value}`;
  });
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`);
}

function verifyManagedSettings(
  file,
  { stat = fs.statSync, read = fs.readFileSync, loopbackBaseUrl = "" } = {},
) {
  const { baseUrl, problem } = expectedBaseUrl(loopbackBaseUrl);
  if (problem !== undefined) throw new LaneError(problem);
  let info;
  try {
    info = stat(file);
  } catch {
    throw new LaneError(
      `${file} is missing: run the apply-claude-managed-settings action before runner isolation`,
    );
  }
  if (info.uid !== 0) throw new LaneError(`${file} is not owned by root`);
  if ((info.mode & 0o022) !== 0)
    throw new LaneError(`${file} is writable by group or others`);
  let settings;
  try {
    settings = JSON.parse(read(file, "utf8"));
  } catch {
    throw new LaneError(`${file} is not JSON`);
  }
  const wrong = settingsProblem(settings, baseUrl);
  if (wrong !== null) throw new LaneError(`${file} ${wrong}`);
}

function dockerReachable(socket) {
  if (!fs.existsSync(socket)) return false;
  try {
    fs.accessSync(socket, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function verifyEnvironment(env) {
  const unsafe = Object.keys(env)
    .filter((name) => {
      const upper = name.toUpperCase();
      return (
        UNSAFE_VARIABLES.has(upper) ||
        (upper.endsWith("_PROXY") && upper !== "NO_PROXY")
      );
    })
    .filter((name) => (env[name] ?? "") !== "")
    .sort();
  if (unsafe.length > 0) {
    throw new LaneError(
      `the step environment sets ${unsafe.join(", ")}: no head code may run before run-claude-cli, and none of these may reach the CLI`,
    );
  }
}

function verifyIsolation({
  managedSettings,
  env = process.env,
  spawn = spawnSync,
  dockerSocket = DOCKER_SOCKET,
  ...io
}) {
  verifyEnvironment(env);
  verifyManagedSettings(managedSettings, {
    ...io,
    loopbackBaseUrl: env.LANE_LOOPBACK_BASE_URL ?? "",
  });
  if (spawn("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0) {
    throw new LaneError(
      "sudo still works: run runner isolation before run-claude-cli",
    );
  }
  if (dockerReachable(dockerSocket)) {
    throw new LaneError(
      `${dockerSocket} is writable: runner isolation must remove docker access`,
    );
  }
  const probe = spawn("bwrap", BWRAP_PROBE, { stdio: "ignore" });
  if (probe.error?.code === "ENOENT") {
    throw new LaneError(
      "bubblewrap is missing: CLAUDE_CODE_SUBPROCESS_ENV_SCRUB needs it",
    );
  }
  if (probe.status !== 0) {
    throw new LaneError(
      `bwrap ${BWRAP_PROBE.join(" ")} failed: bubblewrap cannot create a PID namespace. In a Docker worker, Docker's default seccomp profile blocks it: set the ci-runner target's seccompProfile: userns. On an Ubuntu 24.04 host run \`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\` in runner isolation, before sudo is removed (see .github/actions/install-subprocess-isolation)`,
    );
  }
  if (!sandboxEnabled(env)) return;
  const socat = spawn("socat", ["-V"], { stdio: "ignore" });
  if (socat.error || socat.status !== 0) {
    throw new LaneError(
      `socat is missing or does not run (${socat.error?.code ?? `exit ${socat.status}`}): Claude Code's sandbox needs it for its network proxy. Install it with bubblewrap in runner isolation, or set the sandbox input to false`,
    );
  }
}

function mustRun(spawn, what, command, args, options) {
  const result = spawn(command, args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0) {
    const why = result.error
      ? (result.error.code ?? result.error.message)
      : `exit ${result.status}`;
    throw new LaneError(`${what} failed (${why})`);
  }
  return result;
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let read = fs.readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = fs.readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function verifyInstalledTree(prefix, version, platformPackage) {
  const modules = path.join(prefix, "node_modules");
  const allowed = new Set([".bin", ".package-lock.json", "@anthropic-ai"]);
  const extra = fs.readdirSync(modules).filter((name) => !allowed.has(name));
  const scoped = fs.readdirSync(path.join(modules, "@anthropic-ai")).sort();
  const expected = [CLI_PACKAGE, platformPackage]
    .map((name) => name.split("/")[1])
    .sort();
  if (extra.length > 0 || scoped.join(",") !== expected.join(",")) {
    throw new LaneError(
      `the install tree holds ${[...extra, ...scoped].join(", ")}, not exactly ${CLI_PACKAGE} and ${platformPackage}`,
    );
  }
  for (const name of [CLI_PACKAGE, platformPackage]) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(modules, name, "package.json"), "utf8"),
    );
    if (manifest.version !== version) {
      throw new LaneError(
        `${name} installed at ${manifest.version}, not ${version}`,
      );
    }
  }
}

function auditSignatures(spawn, { cwd, prefix, registry }) {
  const audit = mustRun(
    spawn,
    "npm audit signatures",
    "npm",
    ["audit", "signatures", registry, "--color=false", "--prefix", prefix],
    { cwd },
  );
  const report = String(audit.stdout ?? "");
  if (
    !/^audited 2 packages in /mu.test(report) ||
    !/^2 packages have verified registry signatures$/mu.test(report)
  ) {
    throw new LaneError(
      `npm audit signatures did not verify both ${CLI_PACKAGE} packages: ${JSON.stringify(report.trim())}`,
    );
  }
  return report.match(/^audited .*$/mu)[0];
}

function signedManifestEntry(spawn, { dir, version, platform }) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    key: path.join(dir, "claude-code.asc"),
    manifest: path.join(dir, "manifest.json"),
    signature: path.join(dir, "manifest.json.sig"),
  };
  const urls = {
    key: SIGNING_KEY_URL,
    manifest: `${RELEASES_URL}/${version}/manifest.json`,
    signature: `${RELEASES_URL}/${version}/manifest.json.sig`,
  };
  for (const name of Object.keys(files)) {
    mustRun(
      spawn,
      `download ${urls[name]}`,
      "curl",
      ["--proto", "=https", "-fsSL", "-o", files[name], urls[name]],
      { cwd: dir },
    );
  }
  const home = fs.mkdtempSync(path.join(dir, "gnupg-"));
  fs.chmodSync(home, 0o700);
  const gpg = ["--batch", "--homedir", home];
  mustRun(spawn, "gpg --import", "gpg", [...gpg, "--import", files.key], {
    cwd: dir,
  });
  const verify = mustRun(
    spawn,
    "gpg --verify of the release manifest",
    "gpg",
    [...gpg, "--status-fd", "1", "--verify", files.signature, files.manifest],
    { cwd: dir },
  );
  const status = String(verify.stdout ?? "").split("\n");
  const goodSig = status.some((line) => line.startsWith("[GNUPG:] GOODSIG "));
  const signedBy = status
    .filter((line) => line.startsWith("[GNUPG:] VALIDSIG "))
    .map((line) => line.trim().split(" ").at(-1));
  if (
    !goodSig ||
    signedBy.length !== 1 ||
    signedBy[0] !== SIGNING_KEY_FINGERPRINT
  ) {
    throw new LaneError(
      `the ${version} release manifest is not signed by key ${SIGNING_KEY_FINGERPRINT}`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(files.manifest, "utf8"));
  } catch {
    throw new LaneError(`the ${version} release manifest is not JSON`);
  }
  if (manifest.version !== version) {
    throw new LaneError(
      `the signed manifest is for ${JSON.stringify(manifest.version)}, not ${version}`,
    );
  }
  const entry = manifest.platforms?.[platform];
  if (!/^[0-9a-f]{64}$/u.test(entry?.checksum ?? "")) {
    throw new LaneError(
      `the signed ${version} manifest has no ${platform} checksum`,
    );
  }
  return entry;
}

function install(
  env,
  { spawn = spawnSync, platform = `${process.platform}-${process.arch}` } = {},
) {
  const registry = `--registry=${NPM_REGISTRY}`;
  const cwd = env.LANE_WORK_DIR;
  const npmVersion = mustRun(spawn, "npm --version", "npm", ["--version"], {
    cwd,
  });
  process.stdout.write(
    `run-claude-cli: npm ${String(npmVersion.stdout).trim()}\n`,
  );
  const version = resolveCliVersion(env.LANE_CLI_VERSION_INPUT, () => {
    const view = spawn("npm", ["view", registry, CLI_PACKAGE, "version"], {
      cwd,
      encoding: "utf8",
    });
    if (view.status !== 0)
      throw new LaneError(`npm view ${CLI_PACKAGE} version failed`);
    return view.stdout;
  });
  const platformPackage = `${CLI_PACKAGE}-${platform}`;
  const prefix = path.join(cwd, "cli");
  fs.mkdirSync(prefix, { recursive: true });
  // npm 12 blocks dependency install scripts without a root allowScripts entry
  // (https://docs.npmjs.com/cli/v12/commands/npm-approve-scripts).
  fs.writeFileSync(
    path.join(prefix, "package.json"),
    `${JSON.stringify({ allowScripts: { [`${CLI_PACKAGE}@${version}`]: true } }, null, 2)}\n`,
  );
  mustRun(
    spawn,
    `npm install ${CLI_PACKAGE}@${version}`,
    "npm",
    [
      "install",
      registry,
      "--save-exact",
      "--no-audit",
      "--no-fund",
      "--prefix",
      prefix,
      `${CLI_PACKAGE}@${version}`,
    ],
    { cwd, stdio: ["ignore", "ignore", "inherit"] },
  );
  process.stdout.write(`run-claude-cli: Claude Code CLI ${version}\n`);
  verifyInstalledTree(prefix, version, platformPackage);
  const audited = auditSignatures(spawn, { cwd, prefix, registry });
  process.stdout.write(
    `run-claude-cli: npm audit signatures: ${audited}, both verified\n`,
  );

  const entry = signedManifestEntry(spawn, {
    dir: path.join(cwd, "cli-manifest"),
    version,
    platform,
  });
  const cliPath = path.join(prefix, "node_modules", ".bin", "claude");
  const checksum = sha256File(fs.realpathSync(cliPath));
  process.stdout.write(
    `run-claude-cli: ${platform} binary sha256 ${checksum}, signed manifest ${entry.checksum}\n`,
  );
  if (checksum !== entry.checksum) {
    throw new LaneError(
      `the installed ${platform} binary does not match the signed ${version} manifest`,
    );
  }
  const reported = mustRun(
    spawn,
    `${cliPath} --version`,
    cliPath,
    ["--version"],
    { cwd },
  );
  process.stdout.write(`run-claude-cli: ${String(reported.stdout).trim()}\n`);
  writeOutputs(env.GITHUB_OUTPUT, {
    "cli-version": version,
    "cli-path": cliPath,
  });
}

function structuredOutputText(config, laneClass, executionFile) {
  if (config.jsonSchema === "" || laneClass !== "") return null;
  const value = finalResult(
    readMessages(executionFile) ?? [],
  )?.structured_output;
  return value !== null && typeof value === "object"
    ? JSON.stringify(value)
    : null;
}

async function run(env) {
  verifyEnvironment(env);
  const config = readConfig(env);
  const token = crypto.randomBytes(16).toString("hex");
  process.stdout.write(`::stop-commands::${token}\n`);
  let outcome;
  try {
    outcome = await runLeg(config, { baseEnv: env });
  } finally {
    process.stdout.write(`::${token}::\n`);
  }
  const logFile = path.join(
    config.resultsDir || config.workDir,
    "run-claude-cli-log.jsonl",
  );
  const secrets = [config.leg.value];
  const logText = `${outcome.records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const clean = !holdsCredential(logText, secrets);
  if (clean) fs.writeFileSync(logFile, logText);
  const structuredText = structuredOutputText(
    config,
    outcome.outputs["lane-class"],
    outcome.outputs["execution-file"],
  );
  const structuredClean =
    structuredText === null || !holdsCredential(structuredText, secrets);
  const structuredFile = path.join(
    config.resultsDir || config.workDir,
    "structured-output.json",
  );
  const structuredWritten = structuredText !== null && structuredClean;
  if (structuredWritten) fs.writeFileSync(structuredFile, structuredText);
  const laneClass =
    outcome.outputs["lane-class"] ||
    (clean && structuredClean ? "" : "credential-stop");
  writeOutputs(env.GITHUB_OUTPUT, {
    ...outcome.outputs,
    "lane-class": laneClass,
    "execution-file-clean": String(
      fileClean(outcome.outputs["execution-file"], secrets),
    ),
    "log-file": clean ? logFile : "",
    "structured-output-file": structuredWritten ? structuredFile : "",
  });
  if (env.GITHUB_STEP_SUMMARY && clean) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### run-claude-cli: ${config.lane} (${config.role})\n\n${summaryTable(outcome.records, outcome.outputs["handoff-reason"])}\n`,
    );
  }
  // After the stop-commands block: the runner ignores workflow commands inside it
  // (https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands).
  const warning = clean ? usageWarning(outcome.records[0]) : null;
  if (warning !== null) process.stdout.write(`${warning}\n`);
  if (outcome.telemetryWarning) {
    process.stdout.write(
      `::warning title=run-claude-cli telemetry::${outcome.telemetryWarning}\n`,
    );
  }
  if (
    outcome.outputs["handoff-reason"] === "auth" &&
    config.leg.leg === "subscription"
  ) {
    const after = config.handoffOnly
      ? "No further leg runs."
      : "The fallback job runs instead.";
    process.stdout.write(
      `::warning title=run-claude-cli credential::class=auth: the API refused ${outcome.outputs.credential}; the owner must replace the secret. ${after}\n`,
    );
  }
  if (!clean) {
    throw new LaneError(
      "the execution log held a credential and was not written",
    );
  }
  if (!structuredClean) {
    throw new LaneError(
      "the structured output held a credential and was not written",
    );
  }
  if (laneClass !== "") {
    const facts = errorTokens(outcome.records[0]);
    throw new LaneError(
      `${config.lane} ended class=${laneClass} on ${outcome.outputs.credential}${facts === "" ? "" : ` ${facts}`}`,
    );
  }
}

if (require.main === module) {
  (async () => {
    const command = process.argv[2];
    if (command === "verify-isolation") {
      verifyIsolation({ managedSettings: process.env.LANE_MANAGED_SETTINGS });
    } else if (command === "install") {
      install(process.env);
    } else if (command === "run") {
      await run(process.env);
    } else {
      throw new LaneError(`unknown command ${JSON.stringify(command)}`);
    }
  })().catch((error) => {
    const known = error instanceof LaneError;
    if (!known) console.error(error);
    const message = known
      ? error.message
      : "unexpected failure (see the step log)";
    process.stdout.write(`::error title=run-claude-cli::${message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  CREDENTIAL_VARIABLES,
  FALLBACK_SECRET,
  FILE_COMMAND_VARIABLES,
  LaneError,
  LIVE_VALUE_CHARS,
  LIVE_WITHHELD,
  NPM_REGISTRY,
  SANDBOX_SETTINGS,
  SIGNING_KEY_FINGERPRINT,
  cliArgs,
  fileClean,
  handoffReason,
  holdsCredential,
  install,
  judgeLeg,
  legEnv,
  linesToMessages,
  lockTrees,
  readConfig,
  readOnlyPaths,
  restoreModes,
  resolveCliVersion,
  run,
  runLeg,
  summaryTable,
  usageWarning,
  verifyEnvironment,
  verifyIsolation,
  verifyManagedSettings,
};
