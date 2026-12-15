"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const {
  limitStopFrom,
  runContext,
} = require("../report-lane-outcome/classify.cjs");
const {
  CREDENTIAL_VARIABLES,
  FILE_COMMAND_VARIABLES,
  LaneError,
  holdsCredential,
} = require("./lane-shared.cjs");
const { readDenyRules } = require("./runner-root.cjs");

const LIVE_VALUE_CHARS = 200;
const LIVE_WITHHELD = "[line withheld: it matched the credential check]";
const OTEL_INHERITED =
  /^(?:OTEL_|CLAUDE_CODE_OTEL_|BETA_TRACING_ENDPOINT$|ENABLE_BETA_TRACING_DETAILED$)/u;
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
  const denyRead = config.denyRead ?? [];
  const settings = config.sandbox ? JSON.parse(SANDBOX_SETTINGS) : {};
  if (config.sandbox && denyRead.length > 0) {
    settings.sandbox.filesystem = { denyRead: [...denyRead] };
  }
  const permissions = {
    ...(config.blockOutsideReads
      ? { blockReadsOutsideWorkingDirectories: true }
      : {}),
    ...(denyRead.length > 0 ? { deny: readDenyRules(denyRead) } : {}),
  };
  if (Object.keys(permissions).length > 0) settings.permissions = permissions;
  return Object.keys(settings).length === 0
    ? []
    : ["--settings", JSON.stringify(settings)];
}

function cliArgs(config) {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    ...(config.model === "" ? [] : ["--model", config.model]),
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

function plural(count, unit) {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function limitsNotice(config) {
  const limits = [];
  const maxTurns = Number(config.maxTurns);
  if (Number.isInteger(maxTurns) && maxTurns > 0) {
    limits.push(plural(maxTurns, "turn"));
  }
  const timeoutMs = Number(config.legTimeoutMs);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    limits.push(
      timeoutMs % 60_000 === 0
        ? plural(timeoutMs / 60_000, "minute")
        : plural(Math.ceil(timeoutMs / 1000), "second"),
    );
  }
  if (limits.length === 0) return "";
  const stop =
    limits.length === 1
      ? limits[0]
      : `${limits.join(" or ")}, whichever comes first`;
  return `This run is stopped at ${stop}. Use what the task needs within that; if it cannot all fit, leave the finished part coherent and say what remains.`;
}

function promptText(config, file = config.promptFile) {
  const prompt = fs.readFileSync(file, "utf8");
  if (prompt.trim() === "") throw new LaneError("prompt-file is empty");
  const preamble = config.preamble.trim();
  if (preamble === "") return prompt;
  const notice = limitsNotice(config);
  return notice === ""
    ? `${preamble}\n\n${prompt}`
    : `${preamble}\n\n${notice}\n\n${prompt}`;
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

module.exports = {
  LIVE_VALUE_CHARS,
  LIVE_WITHHELD,
  SANDBOX_SETTINGS,
  cliArgs,
  legCommand,
  legEnv,
  limitWatch,
  liveView,
  parseLine,
  limitsNotice,
  promptText,
  runChild,
};
