"use strict";

const { spawn: spawnAsync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  isCreditStop,
  readMessages,
  readRunRecord,
  stopReasonFromMessages,
} = require("../report-lane-outcome/classify.cjs");
const {
  apiErrorStatus,
  finalResult,
  handoffReason,
  judgeLeg,
  legRecord,
  linesToMessages,
} = require("./lane-judge.cjs");
const {
  lockTrees,
  readOnlyPaths,
  restoreFiles,
  restoreModes,
  snapshotFiles,
} = require("./lane-sandbox.cjs");
const { holdsCredential } = require("./lane-shared.cjs");
const {
  legCommand,
  legEnv,
  limitWatch,
  liveView,
  parseLine,
  promptText,
  runChild,
} = require("./lane-stream.cjs");
const { startOtlpReceiver } = require("./otlp-receiver.cjs");

const MAX_LEG_STDOUT_BYTES = 256 * 1024 * 1024;
const OTEL_FILE = "otel.jsonl";
const OTEL_WARNINGS = {
  start:
    "the telemetry receiver did not start, so this leg ran without telemetry",
  empty: "the telemetry receiver got nothing from this leg",
  capped:
    "the telemetry limit was reached, so part of this leg's telemetry is left out",
  credential: "the leg's telemetry held a credential and is left out",
  failed: "the leg's telemetry could not be kept",
};

async function openReceiver(start) {
  try {
    return await start();
  } catch {
    return null;
  }
}

async function keepTelemetry(receiver, resultsDir, secretValues) {
  if (receiver === null) return { file: "", warning: OTEL_WARNINGS.start };
  try {
    const { text, dropped } = await receiver.stop();
    if (holdsCredential(text, secretValues)) {
      return { file: "", warning: OTEL_WARNINGS.credential };
    }
    const capped = dropped > 0 ? OTEL_WARNINGS.capped : "";
    if (text === "")
      return { file: "", warning: capped || OTEL_WARNINGS.empty };
    const file = path.join(resultsDir, OTEL_FILE);
    fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return { file, warning: capped };
  } catch {
    return { file: "", warning: OTEL_WARNINGS.failed };
  }
}

async function runLeg(config, options = {}) {
  const {
    baseEnv = process.env,
    spawn = spawnAsync,
    now = () => new Date(),
    maxStdoutBytes = MAX_LEG_STDOUT_BYTES,
    write = (text) => process.stdout.write(text),
    startReceiver = startOtlpReceiver,
  } = options;
  const prompt = promptText(config);
  const { leg } = config;
  const resultsDir = config.resultsDir || config.workDir;
  const executionFile = path.join(resultsDir, "leg-1-execution.json");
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
    fs.writeFileSync(path.join(resultsDir, "leg-1.jsonl"), stdout);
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
        telemetry = await keepTelemetry(receiver, resultsDir, [leg.value]);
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
  const stopReason = stopReasonFromMessages(judged.messages);
  const cacheCreationTokens = record.usage.cache_creation_input_tokens;
  return {
    records: [record],
    structuredOutput: finalResult(judged.messages)?.structured_output,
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
      ...(cacheCreationTokens !== null
        ? { "cache-creation-tokens": String(cacheCreationTokens) }
        : {}),
      ...(stopReason !== null ? { "stop-reason": stopReason } : {}),
      ...(reason !== "" ? { "fallback-reason": reason } : {}),
      ...(telemetryOn ? { "otel-file": telemetry.file } : {}),
      ...(config.requireSlashCommand ? { "slash-command": slashCommand } : {}),
    },
  };
}

module.exports = {
  runLeg,
};
