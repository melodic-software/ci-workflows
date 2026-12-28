"use strict";

const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const { loadStandardsModuleFromRoot } = require("./load-standards-module.cjs");

const CHECKOUT = path.join(__dirname, "../actions/download-standards/checkout.sh");

const STANDARDS_ROOT =
  process.env.REAL_STANDARDS_ROOT ||
  execFileSync("bash", [CHECKOUT], {
    encoding: "utf8",
    env: { RUNNER_TEMP: os.tmpdir(), ...process.env },
  }).trim();

function loadStandardsEngine(relativeModulePath) {
  const loaded = loadStandardsModuleFromRoot(STANDARDS_ROOT, relativeModulePath);
  if (loaded === null) throw new Error(`${STANDARDS_ROOT} has no ${relativeModulePath}`);
  return loaded.module;
}

module.exports = { loadStandardsEngine, STANDARDS_ROOT };
