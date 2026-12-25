"use strict";

const { loadStandardsEngine } = require("../../scripts/load-standards-engine.cjs");

const ENGINE_REL_PATH = "components/actions-lock/verify-actions-lock.mjs";

const delegated = loadStandardsEngine(process.env, ENGINE_REL_PATH);
if (delegated === null) {
  const { main } = require("../../scripts/verify-actions-lock.cjs");
  process.exitCode = main();
} else {
  process.exitCode = delegated.engine.main(process.argv.slice(2), process.env);
}
