"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { cliArgs, readConfig, run } = require("./lane.cjs");
const {
  SUCCESS,
  captureStdout,
  configEnv,
  legFile,
  result,
  root,
  runEnv,
} = require("./lane-test-helpers.cjs");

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

test("a leg warns, and still passes, only when no model of the asked family answered", async () => {
  const cases = [
    ["opus", ["claude-sonnet-5-5"], true],
    ["opus", ["claude-sonnet-5-5", "claude-haiku-5-5"], true],
    ["claude-fable-5-2", ["claude-opus-5-6"], true],
    ["sonnet", ["claude-3-opus-20240229"], true],
    ["opus", ["claude-opus-5-6", "claude-haiku-5-5"], false],
    ["Opus[1m]", ["claude-opus-4-6[1m]"], false],
    ["claude-sonnet-5", ["claude-3-5-sonnet-20241022"], false],
    ["haiku", ["us.anthropic.claude-haiku-4-5-20251001-v1:0"], false],
    ["fable", ["claude-fable-5-2"], false],
    ["best", ["claude-sonnet-5-5"], null],
    ["default", ["claude-sonnet-5-5"], null],
    ["opusplan", ["claude-sonnet-5-5"], null],
    ["", ["claude-sonnet-5-5"], null],
    ["opus", ["gateway-model"], null],
    ["opus", [], null],
  ];
  for (const [index, [asked, answered, expected]] of cases.entries()) {
    const label = `${asked} -> ${answered}`;
    const dir = path.join(root, `run-model-${index}`);
    const env = runEnv(dir, { LANE_MODEL: asked });
    env.FAKE_KEY = legFile(dir, "key.jsonl", [
      SUCCESS[0],
      result({
        modelUsage: Object.fromEntries(answered.map((name) => [name, {}])),
      }),
    ]);
    const lines = await captureStdout(() => run(env));
    const outputs = fs.readFileSync(env.GITHUB_OUTPUT, "utf8");
    const record = JSON.parse(
      fs.readFileSync(/^log-file=(.+)$/mu.exec(outputs)[1], "utf8"),
    );
    const note = `Asked for model ${asked}, but another family answered: ${answered}`;
    const expectedNotes = expected ? [note] : [];

    assert.match(outputs, /^lane-class=$/mu, label);
    assert.equal(record.other_family_answered, expected, label);
    assert.deepEqual(
      lines.filter((l) => l.includes("title=run-claude-cli model::")),
      expectedNotes.map((n) => `::warning title=run-claude-cli model::${n}`),
      label,
    );
    assert.deepEqual(
      fs
        .readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("Asked for model")),
      expectedNotes,
      label,
    );
  }
});
