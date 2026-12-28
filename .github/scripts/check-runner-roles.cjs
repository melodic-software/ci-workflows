"use strict";

const { runStandardsEngine } = require("./run-standards-engine.cjs");

const ENGINE = "components/runner-roles/check-runner-roles.mjs";

function main(env = process.env, log = (line) => process.stdout.write(`${line}\n`), argv = []) {
  return runStandardsEngine(
    env,
    ENGINE,
    ({ module: engine, standardsRoot }) =>
      engine.main(
        argv,
        { ...env, INPUT_STANDARDS_ROOT: standardsRoot, INPUT_VARIABLES: env.INPUT_VARIABLES ?? "" },
        log,
      ),
    log,
  );
}

if (require.main === module) {
  process.exitCode = main(process.env, undefined, process.argv.slice(2));
}

module.exports = Object.freeze({ main });
