"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const { loadStandardsModuleFromRoot } = require("./load-standards-module.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const CHECKOUT = path.join(__dirname, "../actions/download-standards/checkout.sh");

function checkOutStandards() {
  const env = process.env.RUNNER_TEMP
    ? process.env
    : { ...process.env, RUNNER_TEMP: makeTemporaryDirectory("standards-"), STANDARDS_DIR: "" };
  return execFileSync("bash", [CHECKOUT], { encoding: "utf8", env }).trim();
}

const STANDARDS_ROOT = process.env.REAL_STANDARDS_ROOT || checkOutStandards();

function loadStandardsEngine(relativeModulePath) {
  const loaded = loadStandardsModuleFromRoot(STANDARDS_ROOT, relativeModulePath);
  if (loaded === null) throw new Error(`${STANDARDS_ROOT} has no ${relativeModulePath}`);
  return loaded.module;
}

module.exports = { loadStandardsEngine, STANDARDS_ROOT };
