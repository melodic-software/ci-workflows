"use strict";

const fs = require("node:fs");

const CLI_PACKAGE = "@anthropic-ai/claude-code";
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

/** The secret name of a role's `key` or `subscription` leg, or the shared `fallback` one. */
function secretName(role, leg) {
  if (leg === "fallback") return FALLBACK_SECRET;
  const prefix = role.toUpperCase().replaceAll("-", "_");
  return `${prefix}_${leg === "key" ? "CLAUDE_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"}`;
}

class LaneError extends Error {
  constructor(message) {
    super(message);
    this.name = "LaneError";
  }
}

function switchValue(env, name, label) {
  const value = (env[name] ?? "").trim();
  if (!["", "true", "false"].includes(value)) {
    throw new LaneError(
      `${label} ${JSON.stringify(value)} is not true, false or empty`,
    );
  }
  return value;
}

function switchedOn(env, name, label) {
  return switchValue(env, name, label) !== "false";
}

function sandboxEnabled(env) {
  return switchedOn(env, "LANE_SANDBOX", "sandbox");
}

function optedIn(env, name, label) {
  return switchValue(env, name, label) === "true";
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

function writeOutputs(outputPath, outputs) {
  const lines = Object.entries(outputs).map(([key, value]) => {
    if (String(value).includes("\n"))
      throw new LaneError(`output ${key} holds a newline`);
    return `${key}=${value}`;
  });
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`);
}

module.exports = {
  CLI_PACKAGE,
  CREDENTIAL_VARIABLES,
  FALLBACK_SECRET,
  FILE_COMMAND_VARIABLES,
  LaneError,
  fileClean,
  holdsCredential,
  optedIn,
  sandboxEnabled,
  secretName,
  switchedOn,
  writeOutputs,
};
