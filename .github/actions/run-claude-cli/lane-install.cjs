"use strict";

const path = require("node:path");

const claudeCode = require("../install-claude-code/install.cjs");
const { LaneError, writeOutputs } = require("./lane-shared.cjs");

function install(env, options) {
  let installed;
  try {
    installed = claudeCode.install({
      wanted: (env.LANE_CLI_VERSION_INPUT ?? "").trim() || "latest",
      installDir: path.join(env.LANE_WORK_DIR, "cli"),
      ...options,
    });
  } catch (error) {
    if (error instanceof claudeCode.InstallError)
      throw new LaneError(error.message);
    throw error;
  }
  writeOutputs(env.GITHUB_OUTPUT, {
    "cli-version": installed.version,
    "cli-path": installed.cliPath,
  });
}

module.exports = { install };
