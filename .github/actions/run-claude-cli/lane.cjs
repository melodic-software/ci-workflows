"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { readConfig, resolveLaneOptionsEnv } = require("./lane-config.cjs");
const { install } = require("./lane-install.cjs");
const {
  errorTokens,
  handoffReason,
  judgeLeg,
  linesToMessages,
  modelNote,
  structuredOutputText,
  summaryTable,
  usageWarning,
} = require("./lane-judge.cjs");
const { runLeg } = require("./lane-leg.cjs");
const {
  lockTrees,
  readOnlyPaths,
  restoreModes,
  verifyEnvironment,
  verifyIsolation,
  verifyManagedSettings,
} = require("./lane-sandbox.cjs");
const {
  CREDENTIAL_VARIABLES,
  FALLBACK_SECRET,
  FILE_COMMAND_VARIABLES,
  LaneError,
  fileClean,
  holdsCredential,
  writeOutputs,
} = require("./lane-shared.cjs");
const {
  LIVE_VALUE_CHARS,
  LIVE_WITHHELD,
  SANDBOX_SETTINGS,
  cliArgs,
  legEnv,
} = require("./lane-stream.cjs");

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
  const logFile = path.join(config.resultsDir, "run-claude-cli-log.jsonl");
  const secrets = [config.leg.value];
  const logText = `${outcome.records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const clean = !holdsCredential(logText, secrets);
  if (clean) fs.writeFileSync(logFile, logText);
  const structuredText = structuredOutputText(
    config,
    outcome.outputs["lane-class"],
    outcome.structuredOutput,
  );
  const structuredClean =
    structuredText === null || !holdsCredential(structuredText, secrets);
  const structuredFile = path.join(config.resultsDir, "structured-output.json");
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
  const otherModel = clean
    ? modelNote(outcome.records[0], outcome.outputs["lane-models"])
    : "";
  if (env.GITHUB_STEP_SUMMARY && clean) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### run-claude-cli: ${config.lane} (${config.role})\n\n${summaryTable(outcome.records, outcome.outputs["handoff-reason"])}\n${otherModel === "" ? "" : `\n${otherModel}\n`}`,
    );
  }
  // After the stop-commands block: the runner ignores workflow commands inside it
  // (https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands).
  const warning = clean ? usageWarning(outcome.records[0]) : null;
  if (warning !== null) process.stdout.write(`${warning}\n`);
  if (otherModel !== "") {
    process.stdout.write(
      `::warning title=run-claude-cli model::${otherModel}\n`,
    );
  }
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
      const mergedEnv = resolveLaneOptionsEnv(process.env);
      verifyIsolation({
        managedSettings: mergedEnv.LANE_MANAGED_SETTINGS,
        env: mergedEnv,
      });
    } else if (command === "install") {
      install(resolveLaneOptionsEnv(process.env));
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
  SANDBOX_SETTINGS,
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
  run,
  runLeg,
  summaryTable,
  usageWarning,
  verifyEnvironment,
  verifyIsolation,
  verifyManagedSettings,
};
