"use strict";

const { execFileSync } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const { loadStandardsModuleFromRoot } = require("./load-standards-module.cjs");

const CHECKOUT = path.join(__dirname, "../actions/download-standards/checkout.sh");

const STANDARDS_URL = "https://github.com/melodic-software/standards.git";

function readCurrentCommit() {
  const listing = execFileSync("git", ["ls-remote", STANDARDS_URL, "refs/heads/main"], {
    encoding: "utf8",
  });
  return listing.split("\t", 1)[0];
}

function checkOutStandards() {
  const isFolderNewForEachJob = Boolean(process.env.RUNNER_TEMP);
  const env = isFolderNewForEachJob
    ? process.env
    : { ...process.env, RUNNER_TEMP: os.tmpdir(), STANDARDS_REF: readCurrentCommit() };
  return execFileSync("bash", [CHECKOUT], { encoding: "utf8", env }).trim();
}

const STANDARDS_ROOT = process.env.REAL_STANDARDS_ROOT || checkOutStandards();

function loadStandardsEngine(relativeModulePath) {
  const loaded = loadStandardsModuleFromRoot(STANDARDS_ROOT, relativeModulePath);
  if (loaded === null) throw new Error(`${STANDARDS_ROOT} has no ${relativeModulePath}`);
  return loaded.module;
}

module.exports = { loadStandardsEngine, STANDARDS_ROOT };
