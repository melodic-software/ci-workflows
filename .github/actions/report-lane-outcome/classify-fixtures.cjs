"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const CANARY = "canary-never-publish-this";

const DIAGNOSTIC = "[ede_diagnostic] result_type=api_error last_content_type=text stop_reason=null"; // spellchecker:disable-line

const temporaryDirectory = makeTemporaryDirectory("classify-");
const executionFile = path.join(temporaryDirectory, "execution.json");

function writeExecution(contents) {
  fs.writeFileSync(executionFile, JSON.stringify(contents));
  return executionFile;
}

function errorMessage(errors) {
  return [
    {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 2,
      duration_ms: 42,
      total_cost_usd: 0,
      errors,
    },
  ];
}

module.exports = {
  CANARY,
  DIAGNOSTIC,
  errorMessage,
  executionFile,
  temporaryDirectory,
  writeExecution,
};
