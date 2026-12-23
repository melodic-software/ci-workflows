"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { cliArgs, readConfig } = require("./lane.cjs");
const { configEnv, root } = require("./lane-test-helpers.cjs");

const configFor = (model) =>
  readConfig(
    configEnv({
      LANE_MODEL: model,
      LANE_SANDBOX: "true",
      GITHUB_WORKSPACE: root,
    }),
  );

test("empty or omitted LANE_MODEL leaves --model out while non-empty valid and invalid values remain enforced", () => {
  for (const omitted of ["", "   ", undefined]) {
    const config = configFor(omitted);
    assert.equal(config.model, "");
    assert.equal(cliArgs(config).includes("--model"), false);
  }

  const config = configFor("best");
  assert.equal(config.model, "best");
  const args = cliArgs(config);
  assert.equal(args[args.indexOf("--model") + 1], "best");

  assert.throws(() => configFor("a b"), /model/u);

  const actionYml = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  assert.match(
    actionYml,
    /^\s*LANE_MODEL:\s*""/mu,
    "run-claude-cli/action.yml must default LANE_MODEL to empty string when omitted from options-json",
  );
});
