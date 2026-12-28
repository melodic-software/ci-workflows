"use strict";

const { loadStandardsModule } = require("./load-standards-module.cjs");
const { escapeData } = require("./workflow-commands.cjs");

const NOT_CHECKED = 1;

/** Runs `run` with the engine of the standards checkout of this job, and fails without it. */
function runStandardsEngine(
  env,
  relativeModulePath,
  run,
  log = (line) => process.stdout.write(`${line}\n`),
) {
  const loaded = loadStandardsModule(env, relativeModulePath);
  if (loaded !== null) return run(loaded);
  const message =
    "Nothing was checked, because this step was given no standards checkout that has " +
    `${relativeModulePath}. Fix: re-run the job if the standards download failed, else restore that ` +
    "file in melodic-software/standards. Not a fix: switching the check off.";
  log(`::error::${escapeData(message)}`);
  return NOT_CHECKED;
}

module.exports = { runStandardsEngine };
