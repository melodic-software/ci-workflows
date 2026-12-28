"use strict";

const { runStandardsEngine } = require("./run-standards-engine.cjs");

const ENGINE = "components/actions-lock/verify-actions-lock.mjs";

function main(argv = process.argv.slice(2), env = process.env) {
  return runStandardsEngine(env, ENGINE, ({ module: engine }) => engine.main(argv, env));
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = Object.freeze({ main });
