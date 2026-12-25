"use strict";

const { loadStandardsEngine } = require("../../scripts/load-standards-engine.cjs");

const ENGINE_REL_PATH = "components/runner-roles/check-runner-roles.mjs";

const delegated = loadStandardsEngine(process.env, ENGINE_REL_PATH);
if (delegated === null) {
  const { main } = require("../../scripts/check-runner-roles.cjs");
  process.exitCode = main();
} else {
  const delegatedEnv = {
    ...process.env,
    ...(delegated.fromAmbient ? { INPUT_STANDARDS_ROOT: delegated.standardsRoot } : {}),
    ...(process.env.INPUT_VARIABLES === undefined ? { INPUT_VARIABLES: "" } : {}),
  };
  process.exitCode = delegated.engine.main(process.argv.slice(2), delegatedEnv);
}
